//! An external action races the running peer queues. Each timer competes
//! with real I/O tickets, so an action can land inside an upload or install.
use super::{Fault, World};
use crate::{Device, DeviceDriver, Error, Result};
use std::{
    collections::BTreeMap,
    future::poll_fn,
    pin::Pin,
    task::{Context, Poll},
};
use sync_runtime::{
    execution::coordinator::Store as _, local::events::Change, transfer::v3::TransferChange,
};
use sync_simulation_host::control::Lane;
use sync_vault_io::Writer;

pub struct Step {
    pub peer: usize,
    pub delay: u8,
    pub event: Event,
}

pub enum Event {
    Create(String, Vec<u8>),
    // This create must stay behind the rename that freed its path.
    Reuse(String, Vec<u8>),
    Save(String, Vec<u8>),
    Append(String, Vec<u8>),
    Delete(String),
    Rename(String, String),
    Push,
    Pull,
    Offline(bool),
    Restart,
    Arm(Fault, u8),
}

#[derive(Clone, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Activity {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scans: Vec<super::ScanActivity>,
    pub events: usize,
    pub deferred_edits: usize,
    pub edits_during_sync: usize,
    pub offline_edits: usize,
    pub cancelled: usize,
    pub retries: usize,
    pub faults: Vec<(usize, usize, Fault)>,
}

#[derive(Clone, Copy)]
enum Operation {
    Push,
    Pull,
    Scan,
}

struct Work {
    operation: Operation,
    task: Pin<Box<dyn Future<Output = Result<()>>>>,
    edited: bool,
}

impl Work {
    fn new(device: Device, operation: Operation, retry: bool) -> Self {
        let task = Box::pin(async move {
            match operation {
                Operation::Scan => device.scan().await.map(drop),
                _ if retry => device.retry_transfer().await,
                Operation::Push => device.sync(true).await,
                Operation::Pull => device.sync(false).await,
            }
        });
        Self {
            operation,
            task,
            edited: false,
        }
    }

    // A transfer waiting for the scheduler's retry timer holds no snapshot
    // that a concurrent watcher could invalidate. An explicit scan can run
    // while that timer is still armed.
    fn active(&self, device: &Device) -> bool {
        matches!(self.operation, Operation::Scan) || !device.retry_pending()
    }

    // Only retry these specific stale reads when a concurrent or
    // unresolved watcher event could have invalidated the snapshot.
    fn invalidated(&self, error: &Error, unresolved_edit: bool) -> bool {
        // A drain can scan too. After the runtime exhausts its bounded
        // pre-write attempts, only a watcher overlapping this job can
        // request a fresh pass. An older deferred edit cannot keep it alive.
        if matches!(error, Error::StaleListing) {
            return self.edited;
        }
        (self.edited || unresolved_edit)
            && matches!(
                error,
                Error::MissingFile(_) | Error::Invalidated(_) | Error::SnapshotChanged
            )
    }
}

#[derive(Default)]
struct Actor {
    job: Option<Work>,
    offline: bool,
    push: bool,
    pull: bool,
    rescan: bool,
    scan_before_retry: bool,
    retry_due: Option<Operation>,
    unresolved_edit: bool,
    rename_recovery: bool,
    moved_uploads: BTreeMap<String, String>,
    restart: bool,
    recovering: bool,
    queued: Vec<Event>,
    retries: usize,
}

impl Actor {
    fn retry(&mut self, job: &Work, error: &Error, reopened: bool) -> bool {
        let changed_upload = !matches!(job.operation, Operation::Scan)
            && matches!(error, Error::Invalidated(TransferChange::UploadSource));
        if changed_upload && (reopened || self.rename_recovery) {
            // A network failure can split a move and its cancellation over
            // two drains. One verified cancellation permits one retry.
            self.rename_recovery = false;
        } else if !matches!(error, Error::Injected(_)) {
            if !job.invalidated(error, self.unresolved_edit) {
                return false;
            }
            if job.edited && matches!(error, Error::Invalidated(TransferChange::RenameSource)) {
                self.rename_recovery = true;
            }
        }
        self.recovering = true;
        if matches!(job.operation, Operation::Scan) {
            // Finish a watcher-requested scan even if a transfer is pending.
            self.rescan = true;
            self.scan_before_retry = true;
        } else {
            // Only deliver the scheduler's timer. Scanning here could repair
            // a missing rescan request and queue a push the app never made.
            self.retry_due = Some(job.operation);
        }
        self.retries += 1;
        self.retries <= 32
    }

    fn completed(&mut self, operation: Operation) {
        match operation {
            Operation::Scan => self.scan_before_retry = false,
            // A scan can reopen one dispatched edit and leave another
            // pending. Only a completed push settles the watcher work.
            Operation::Push if !self.rescan => {
                self.unresolved_edit = false;
                self.rename_recovery = false;
            }
            _ => {}
        }
    }

    fn busy(&self) -> bool {
        self.job.is_some()
            || self.retry_due.is_some()
            || self.push
            || self.pull
            || self.rescan
            || self.restart
    }

    fn stop(&mut self, activity: &mut Activity) {
        // Dropping a scan must not acknowledge a watcher event that the
        // previous session did not finish recording.
        if let Some(job) = self.job.take() {
            self.rescan |= matches!(job.operation, Operation::Scan);
            self.recovering = true;
            activity.cancelled += 1;
        }
        self.retry_due = None;
        self.pull = true;
        self.push = true;
    }

    fn poll(&mut self, d: &Device, cx: &mut Context<'_>, observing: bool) -> Poll<Result<()>> {
        if self.offline || self.restart {
            return Poll::Pending;
        }
        if self.job.is_none() {
            let retry = !self.scan_before_retry && self.retry_due.is_some();
            let operation = if retry {
                self.retry_due.take().unwrap()
            } else if !self.scan_before_retry && std::mem::take(&mut self.pull) {
                Operation::Pull
            } else if std::mem::take(&mut self.rescan) {
                self.push = true;
                Operation::Scan
            } else if std::mem::take(&mut self.push) {
                Operation::Push
            } else {
                return Poll::Pending;
            };
            // A cancelled job may already have reopened an upload. Only a
            // transition during this job can explain its own stale source.
            d.store.take_reopened(&mut self.moved_uploads);
            self.job = Some(Work::new(d.clone(), operation, retry));
        }
        // Poll first: the timer can fire and start the retry in this turn.
        // A completed failure may also have armed the next timer already.
        let job = self.job.as_mut().unwrap();
        let result = job.task.as_mut().poll(cx);
        job.edited |= observing && (result.is_ready() || job.active(d));
        result
    }
}

struct Moved {
    id: String,
    // A missed watcher leaves only a content match. Editing the target
    // or reusing the source before the scan makes the move ambiguous.
    unrecorded_from: Option<String>,
}

#[derive(Default)]
struct History {
    moved: BTreeMap<String, Moved>,
}

impl History {
    fn before(&mut self, d: &Device, event: &Event) -> Result<Option<Moved>> {
        match event {
            Event::Rename(old, _) => {
                // Capture the ID before the watcher sees the move. Follow
                // the original through later moves, even across restarts.
                let bytes = d.vault.file(old)?.bytes;
                let id = self
                    .moved
                    .remove(old)
                    .map(|m| m.id)
                    .or_else(|| d.store.published_id(old, &bytes));
                return Ok(id.map(|id| Moved {
                    unrecorded_from: d.store.matching_source(&id, &bytes),
                    id,
                }));
            }
            Event::Delete(path) => {
                self.moved.remove(path);
            }
            Event::Create(name, _)
            | Event::Reuse(name, _)
            | Event::Save(name, _)
            | Event::Append(name, _) => {
                self.moved.retain(|target, moved| {
                    let Some(source) = &moved.unrecorded_from else {
                        return true;
                    };
                    if name != source && name != target {
                        return true;
                    }
                    if !d.store.tracked(target) {
                        return false;
                    }
                    moved.unrecorded_from = None;
                    true
                });
            }
            _ => {}
        }
        Ok(None)
    }

    fn after(&mut self, d: &Device, path: String, mut moved: Moved) {
        // A crash can drop the watcher. A deferred rename may also
        // succeed without recording the destination. Never use the
        // resulting store to choose the expected ID.
        if d.store.tracked(&path) {
            moved.unrecorded_from = None;
        } else if moved.unrecorded_from.is_none() {
            return;
        }
        self.moved.insert(path, moved);
    }
}

struct Schedule<'a> {
    world: &'a mut World,
    actors: Vec<Actor>,
    activity: &'a mut Activity,
    history: History,
    step: usize,
    race_edits: bool,
}

impl Drop for Schedule<'_> {
    fn drop(&mut self) {
        // An early error can skip the normal healing pass.
        for device in &self.world.devices {
            device.faults().disarm();
        }
    }
}

impl Schedule<'_> {
    async fn progress(
        &mut self,
        owner: Option<usize>,
        foreground: impl Future<Output = Result<()>>,
    ) -> Result<()> {
        let mut foreground = std::pin::pin!(foreground);
        self.drive(owner, |_, cx| foreground.as_mut().poll(cx))
            .await
    }

    // When no external action is due, the next real ticket should wake us.
    // Polling every millisecond exhausts the step limit during long backoffs.
    async fn wait_while(&mut self, busy: impl Fn(&[Actor]) -> bool) -> Result<()> {
        if !busy(&self.actors) {
            return Ok(());
        }
        self.drive(None, |actors, _| {
            if busy(actors) {
                Poll::Pending
            } else {
                Poll::Ready(Ok(()))
            }
        })
        .await
    }

    // Poll all queues with the same waker. A cancelled operation drops its
    // outstanding tickets before a replacement session can use the store.
    async fn drive(
        &mut self,
        owner: Option<usize>,
        mut foreground: impl FnMut(&[Actor], &mut Context<'_>) -> Poll<Result<()>>,
    ) -> Result<()> {
        poll_fn(|cx| {
            let mut cancelled = false;
            for (i, actor) in self.actors.iter_mut().enumerate() {
                if actor.restart {
                    self.world.reopen(i)?;
                    actor.restart = false;
                }
                let d = &self.world.devices[i];
                let poll = actor.poll(d, cx, owner == Some(i));
                let hit = d.faults().take_hit();
                if let Some(fault) = hit {
                    self.activity.faults.push((self.step, i, fault));
                    if fault.crashes() {
                        actor.stop(self.activity);
                        actor.restart = true;
                        if owner == Some(i) {
                            cancelled = true;
                            // The save reached the vault, but its watcher
                            // was dropped with the interrupted session.
                            actor.unresolved_edit = true;
                            actor.rescan = true;
                        }
                        cx.waker().wake_by_ref();
                        continue;
                    }
                }
                if let Poll::Ready(result) = poll {
                    let job = actor.job.take().unwrap();
                    let reopened = d.store.take_reopened(&mut actor.moved_uploads);
                    match result {
                        Err(e) if actor.retry(&job, &e, reopened) => self.activity.retries += 1,
                        Err(e) => return Poll::Ready(Err(e)),
                        Ok(()) => actor.completed(job.operation),
                    }
                    cx.waker().wake_by_ref();
                }
            }
            if cancelled {
                Poll::Ready(Ok(()))
            } else {
                foreground(&self.actors, cx)
            }
        })
        .await
    }

    async fn settle(&mut self, i: usize) -> Result<()> {
        self.wait_while(|actors| actors[i].busy()).await?;
        self.actors[i].recovering = false;
        Ok(())
    }

    async fn event(&mut self, step: Step) -> Result<()> {
        let i = step.peer;
        let clock = self.world.clock.clone();
        self.progress(None, async {
            for _ in 0..step.delay {
                clock.wait(Lane::Timer, 1.).await;
            }
            Ok(())
        })
        .await?;
        let actor = &mut self.actors[i];
        match step.event {
            Event::Push => {
                actor.push = true;
                Ok(())
            }
            Event::Pull => {
                actor.pull = true;
                Ok(())
            }
            Event::Arm(fault, skip) => {
                self.world.devices[i].faults().arm(fault, skip);
                Ok(())
            }
            Event::Offline(offline) => {
                if offline {
                    actor.stop(self.activity);
                }
                actor.offline = offline;
                if !offline {
                    self.resume(i).await?;
                }
                Ok(())
            }
            Event::Restart => {
                actor.stop(self.activity);
                self.world.reopen(i)
            }
            action => {
                if !self.race_edits
                    && actor.offline
                    && actor.recovering
                    && !matches!(action, Event::Create(..))
                {
                    self.activity.deferred_edits += 1;
                    actor.queued.push(action);
                    return Ok(());
                }
                self.edit(i, action).await
            }
        }
    }

    async fn resume(&mut self, i: usize) -> Result<()> {
        self.actors[i].offline = false;
        for event in std::mem::take(&mut self.actors[i].queued) {
            self.edit(i, event).await?;
        }
        Ok(())
    }

    async fn edit(&mut self, i: usize, event: Event) -> Result<()> {
        // The ordinary editor waits for its own pending revision to settle
        // before reopening a file. Independent inbox creates can race any
        // I/O, and other devices continue to make progress throughout.
        if !self.race_edits && !self.actors[i].offline && !matches!(event, Event::Create(..)) {
            self.settle(i).await?;
        }
        // Publishing a conflict copy can briefly move the original out of
        // the way. An append must open the original before it can edit it.
        if let Event::Append(path, _) = &event
            && !self.world.devices[i]
                .vault
                .files
                .borrow()
                .contains_key(path)
        {
            if self.actors[i].offline {
                self.activity.deferred_edits += 1;
                self.actors[i].queued.push(event);
                return Ok(());
            }
            self.settle(i).await?;
        }
        let actor = &mut self.actors[i];
        let d = self.world.devices[i].clone();
        let original = self.history.before(&d, &event)?;
        let (path, change) = match event {
            Event::Create(path, bytes) | Event::Reuse(path, bytes) => {
                if d.vault.files.borrow().contains_key(&path) {
                    return Err(format!("create would overwrite {path}").into());
                }
                actor.rename_recovery |= d.store.dispatched_move_from(&path);
                d.vault.put(&path, bytes);
                (path, Change::Create)
            }
            Event::Save(path, bytes) => {
                let exists = d.vault.files.borrow().contains_key(&path);
                d.vault.put(&path, bytes);
                (
                    path,
                    if exists {
                        Change::Modify
                    } else {
                        Change::Create
                    },
                )
            }
            Event::Append(path, bytes) => {
                let mut content = d.vault.file(&path)?.bytes.as_ref().clone();
                content.extend(bytes);
                d.vault.put(&path, content);
                (path, Change::Modify)
            }
            Event::Rename(old_path, path) => {
                d.vault.rename(&old_path, &path).await?;
                if let Some((id, mutation)) = d.store.unconfirmed_upload(&old_path) {
                    actor.moved_uploads.insert(id, mutation);
                }
                (
                    path,
                    Change::Rename {
                        old_path,
                        from_included: true,
                        has_file: true,
                    },
                )
            }
            Event::Delete(path) => {
                d.vault.remove(&path).await?;
                (path, Change::Delete)
            }
            _ => unreachable!(),
        };
        if actor.job.as_ref().is_some_and(|job| job.active(&d)) {
            self.activity.edits_during_sync += 1;
        }
        self.activity.offline_edits += usize::from(actor.offline);

        // Only the watcher for this edit may defer it. A concurrent scan
        // (even on another peer) can fail with the same stale-file error.
        let mut observed = Ok(());
        self.progress(Some(i), async {
            observed = d.observe(&path, change).await;
            Ok(())
        })
        .await?;
        match observed {
            Err(e)
                if d.store.changed(&e)
                    || matches!(e, Error::Unresolved(_) | Error::IgnoredEdit(_)) =>
            {
                self.actors[i].unresolved_edit = true;
                self.actors[i].rescan = true;
                self.actors[i].pull = true;
            }
            other => other?,
        }
        if let Some(moved) = original {
            self.history.after(&self.world.devices[i], path, moved);
        }
        self.actors[i].push = true;
        Ok(())
    }
}

impl World {
    /// Return expected IDs for moves that were recorded or can still
    /// be recovered unambiguously from the private file's contents.
    pub fn play(
        &mut self,
        steps: Vec<Step>,
        activity: &mut Activity,
        race_edits: bool,
    ) -> Result<BTreeMap<String, String>> {
        let clock = self.clock.clone();
        let mut schedule = Schedule {
            actors: (0..self.devices.len()).map(|_| Actor::default()).collect(),
            world: self,
            step: 0,
            history: History::default(),
            race_edits,
            activity,
        };
        clock.run(async move {
            for (index, step) in steps.into_iter().enumerate() {
                schedule.step = index;
                schedule.activity.events += 1;
                if step.peer >= schedule.actors.len() {
                    return Err("unknown peer".into());
                }
                schedule.event(step).await?;
            }
            // Heal partitions, disarm unused faults and let live work finish.
            for (actor, d) in schedule.actors.iter_mut().zip(&schedule.world.devices) {
                d.faults().disarm();
                actor.offline = false;
            }
            for i in 0..schedule.actors.len() {
                schedule.resume(i).await?;
            }
            schedule
                .wait_while(|actors| actors.iter().any(Actor::busy))
                .await?;
            Ok(std::mem::take(&mut schedule.history.moved)
                .into_iter()
                .map(|(path, moved)| (path, moved.id))
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn repeated_saves_during_upload_reach_other_devices() -> Result<()> {
        // Alternate between older and newer I/O in short bursts so a save
        // can overtake an upload, then let the upload overtake its watcher.
        let mut turn = 0;
        let mut world = World::new(2, move |ready| {
            turn += 1;
            if turn / 2 % 2 == 0 {
                *ready.last().unwrap()
            } else {
                ready[0]
            }
        })?;
        world.seed(&[("other.md", b"before")])?;
        let save = |delay, path: &str, bytes: &[u8]| Step {
            peer: 0,
            delay,
            event: Event::Save(path.into(), bytes.to_vec()),
        };
        // The editor saves twice in the same tick while another note uploads.
        world.play(
            vec![
                save(1, "other.md", b"other note"),
                save(1, "note.md", b"first"),
                save(0, "note.md", b"final"),
            ],
            &mut Activity::default(),
            true,
        )?;
        world.pull_all()?;
        world.expect_files(&[("note.md", b"final"), ("other.md", b"other note")])?;
        Ok(())
    }

    #[test]
    fn a_save_does_not_hide_another_peers_stale_scan_commit() -> Result<()> {
        let mut world = World::pair()?;
        let clock = world.clock.clone();
        let mut schedule = Schedule {
            world: &mut world,
            actors: vec![Actor::default(), Actor::default()],
            activity: &mut Activity::default(),
            history: History::default(),
            step: 0,
            race_edits: true,
        };
        // The first peer's scan loses its commit while the second peer saves.
        schedule.actors[0].job = Some(Work {
            operation: Operation::Scan,
            task: Box::pin(async { Err(Error::StaleFile) }),
            edited: false,
        });
        let save = Event::Save("mine.md".into(), b"mine".to_vec());
        assert_eq!(clock.run(schedule.edit(1, save)), Err(Error::StaleFile));
        Ok(())
    }

    #[test]
    fn repeated_outages_allow_a_download_after_long_retry_delays() -> Result<()> {
        use super::super::Request;
        let mut world = World::pair()?;
        let ids = world.seed(&[("note.md", b"base")])?;
        for text in ["first", "second"] {
            world.write(0, "note.md", text)?;
            world.push(0)?;
            world.interrupt_on(1, Request::Pull, Fault::NetworkError, 0)?;
            for _ in 0..5 {
                world.interrupt_on(1, Request::Retry, Fault::NetworkError, 0)?;
            }
            let download = Step {
                peer: 1,
                delay: 1,
                event: Event::Pull,
            };
            world.play(vec![download], &mut Activity::default(), false)?;
            assert_eq!(world.expect_files(&[("note.md", text.as_bytes())])?, ids);
        }
        Ok(())
    }

    #[test]
    fn a_save_during_backoff_is_not_a_concurrent_transfer_edit() -> Result<()> {
        // Wake the editor before the newly scheduled retry timer.
        let mut world = World::pair()?;
        world.write(0, "shared.md", b"published")?;
        world.push(0)?;
        let mut activity = Activity::default();
        let step = |event| Step {
            peer: 1,
            delay: 1,
            event,
        };
        world.play(
            vec![
                step(Event::Arm(Fault::NetworkError, 0)),
                step(Event::Pull),
                step(Event::Save("mine.md".into(), b"mine".to_vec())),
            ],
            &mut activity,
            true,
        )?;
        assert_eq!(activity.retries, 1);
        assert_eq!(activity.edits_during_sync, 0);
        assert_eq!(world.files(1)["shared.md"], b"published");
        world.pull(0)?;
        assert_eq!(world.files(0)["mine.md"], b"mine");
        Ok(())
    }

    #[test]
    fn a_missed_move_has_a_history_check_until_the_match_becomes_ambiguous() -> Result<()> {
        let world = World::pair()?;
        let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
        let d = &world.devices[0];
        let mut history = History::default();
        let rename = Event::Rename("a.md".into(), "b.md".into());
        let moved = history.before(d, &rename)?.unwrap();
        world.clock.run(d.vault.rename("a.md", "b.md"))?;
        // No watcher and no scan have run yet.
        history.after(d, "b.md".into(), moved);
        history.before(d, &Event::Create("other.md".into(), vec![]))?;
        assert_eq!(history.moved["b.md"].id, original);
        history.before(d, &Event::Reuse("a.md".into(), b"replacement".to_vec()))?;
        assert!(history.moved.is_empty());
        Ok(())
    }

    #[test]
    fn matching_diagnostics_do_not_authorize_a_retry() {
        let job = Work {
            operation: Operation::Push,
            task: Box::pin(async { Ok(()) }),
            edited: true,
        };
        let mut actor = Actor::default();
        for error in [
            Error::MissingFile("note.md".into()),
            Error::SnapshotChanged,
            Error::StaleListing,
            Error::Invalidated(TransferChange::UploadSource),
            Error::Invalidated(TransferChange::RenameSource),
            Error::Injected(Fault::NetworkError),
        ] {
            let message = error.to_string();
            assert!(!actor.retry(&job, &Error::Other(message.clone()), true));
            assert!(!actor.retry(&job, &Error::Http(message), true));
        }
        assert!(!actor.busy());
    }

    #[test]
    fn a_verified_cancellation_retries_the_drain_without_injecting_a_scan() {
        let mut actor = Actor::default();
        let job = Work {
            operation: Operation::Push,
            task: Box::pin(async { Ok(()) }),
            edited: false,
        };
        let changed = &Error::Invalidated(TransferChange::UploadSource);
        assert!(!actor.retry(&job, &Error::MissingFile("note.md".into()), true));
        assert!(actor.retry(&job, changed, true));
        assert!(actor.retry_due.is_some());
        assert!(!actor.push && !actor.pull);
        assert!(!actor.rescan && !actor.scan_before_retry);
        assert!(!actor.retry(&job, changed, false));
        assert_eq!(actor.retries, 1);
    }

    #[test]
    fn a_racing_rename_can_invalidate_one_more_drain_without_injecting_a_scan() {
        let mut actor = Actor::default();
        let rename = Work {
            operation: Operation::Push,
            task: Box::pin(async { Ok(()) }),
            edited: true,
        };
        let pull = Work {
            operation: Operation::Pull,
            task: Box::pin(async { Ok(()) }),
            edited: false,
        };
        let changed = &Error::Invalidated(TransferChange::UploadSource);
        assert!(!actor.retry(&pull, changed, false));
        assert!(actor.retry(
            &rename,
            &Error::Invalidated(TransferChange::RenameSource),
            false
        ));
        assert!(matches!(actor.retry_due.take(), Some(Operation::Push)));
        assert!(!actor.rescan && !actor.scan_before_retry && !actor.push);
        assert!(!actor.retry(&pull, &Error::MissingFile("note.md".into()), false));
        assert!(actor.retry(&pull, &Error::Injected(Fault::NetworkError), false));
        assert!(actor.retry(&pull, changed, false));
        assert!(matches!(actor.retry_due.take(), Some(Operation::Pull)));
        assert!(!actor.rescan && !actor.scan_before_retry && !actor.push);
        assert!(!actor.retry(&pull, changed, false));

        assert!(actor.retry(
            &rename,
            &Error::Invalidated(TransferChange::RenameSource),
            false
        ));
        actor.completed(Operation::Push);
        assert!(!actor.retry(&pull, changed, false));
    }

    #[test]
    fn a_retry_preserves_an_explicit_watcher_scan_through_interruption() {
        let mut actor = Actor {
            rescan: true,
            ..Actor::default()
        };
        let mut job = Work {
            operation: Operation::Pull,
            task: Box::pin(async { Ok(()) }),
            edited: true,
        };
        assert!(actor.retry(&job, &Error::StaleListing, false));
        assert!(matches!(actor.retry_due.take(), Some(Operation::Pull)));
        assert!(std::mem::take(&mut actor.rescan));
        assert!(!actor.scan_before_retry);
        job.operation = Operation::Scan;
        assert!(actor.retry(&job, &Error::StaleListing, false));
        actor.stop(&mut Activity::default());
        assert!(actor.scan_before_retry && actor.rescan);
        assert!(actor.retry_due.is_none());
    }

    #[test]
    fn a_rename_reversal_only_invalidates_a_transfer_with_a_pending_edit() {
        let mut job = Work {
            operation: Operation::Push,
            task: Box::pin(async { Ok(()) }),
            edited: false,
        };
        let error = &Error::Invalidated(TransferChange::RenameSource);
        assert!(!job.invalidated(error, false));
        assert!(job.invalidated(error, true));
        job.edited = true;
        assert!(job.invalidated(error, false));
        assert!(!job.invalidated(&"Duplicate store key".into(), true));
    }

    #[test]
    fn an_old_unresolved_edit_cannot_renew_an_exhausted_scan() {
        let mut job = Work {
            operation: Operation::Scan,
            task: Box::pin(async { Ok(()) }),
            edited: false,
        };
        assert!(!job.invalidated(&Error::StaleListing, true));
        assert!(job.invalidated(&Error::Invalidated(TransferChange::UploadSource), true));
        assert!(!job.invalidated(&Error::SnapshotChanged, false));
        job.edited = true;
        assert!(job.invalidated(&Error::SnapshotChanged, false));
        assert!(job.invalidated(&Error::StaleListing, false));
        assert!(!job.invalidated(&"commit failed".into(), true));
    }
}
