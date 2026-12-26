use super::{local::LocalIo, *};
use notify::{
    Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher, event::ModifyKind,
};
use std::{
    collections::BTreeSet,
    path::Path,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use sync_resources::memory::{ContentReservation, Hold, LocalStages};
use sync_runtime::application::blocks::upload_purpose;
use sync_runtime::{
    local::events::{
        self, Change, FileRead, Observer, Outcome,
        dispatch::{Inspection, Kind, Rename, Source},
    },
    operations::events::{EventHost, QueuedEvent, submit},
};

/// Structural and ambiguous events need the scanner's rename and deferred-path
/// handling. Ordinary content changes can use the runtime's single-file path.
#[derive(Default)]
struct Changes {
    rescan: bool,
    modified: BTreeSet<String>,
    last_modified: Option<Instant>,
}
impl Changes {
    fn add(&mut self, base: &Path, event: notify::Result<Event>) -> bool {
        let Ok(event) = event else {
            self.rescan = true;
            return true;
        };
        if event.need_rescan() {
            self.rescan = true;
            return true;
        }
        if matches!(event.kind, EventKind::Access(_)) {
            return false;
        }
        let mut changed = event.paths.is_empty();
        self.rescan |= changed;
        for path in &event.paths {
            let Some(relative) = path.strip_prefix(base).ok().and_then(Path::to_str) else {
                self.rescan = true;
                return true;
            };
            let path = relative.replace(std::path::MAIN_SEPARATOR, "/");
            if path
                .split('/')
                .any(|c| c.eq_ignore_ascii_case(".synch") || c.eq_ignore_ascii_case(".git"))
            {
                continue;
            }
            changed = true;
            if matches!(event.kind, EventKind::Modify(ModifyKind::Data(_)))
                && self.modified.len() < 256
            {
                self.modified.insert(path);
                self.last_modified = Some(Instant::now());
            } else {
                self.rescan = true;
            }
        }
        changed
    }
}
struct Modified {
    received: Option<Instant>,
    stages: LocalStages<Vec<u8>, Error>,
    run: Run,
    path: String,
}
impl Source for Modified {
    type Error = Error;
    type File = ();
    fn elapsed_ms(&self) -> f64 {
        self.received
            .map_or(0., |at| at.elapsed().as_secs_f64() * 1000.)
    }
    fn current(&self) -> Result<bool> {
        self.stages.check()?;
        Ok(self.run.watcher.borrow().is_some())
    }
    fn kind(&self) -> Result<Kind> {
        Ok(Kind::Watch)
    }
    fn path(&self) -> Result<String> {
        Ok(self.path.clone())
    }
    fn file(&self) {}
    fn rename(&self) -> Result<Rename<()>> {
        Err(invalid("Unexpected rename in content notification"))
    }
    async fn inspect(&self) -> Result<Inspection<()>> {
        self.stages
            .disk(async |_| {
                let vault = &self.run.vault;
                if vault.excluded(&self.path)?
                    || !vault.rules.select(&self.path, false).included
                    || vault.file_stat(&self.path)?.is_none()
                {
                    return Ok(Inspection::Ignore);
                }
                Ok(Inspection::File(()))
            })
            .await
    }
}
impl Observer for LocalIo<String> {
    type Reservation = Option<ContentReservation<Vec<u8>, Error>>;
    fn scan_pending(&self) -> bool {
        self.engine.scan_pending()
    }
    async fn prepare_local(&mut self) -> Result<()> {
        self.edits = self.run.edit_protocol().await?;
        Ok(())
    }
    fn can_read(&self, _: f64) -> bool {
        self.can_digest(&self.source)
    }
    async fn reserve(&self, _: f64) -> Result<Self::Reservation> {
        if self.live.stages.is_none() {
            return Ok(None);
        }
        let grant = self
            .stages
            .guard(
                self.live
                    .budget
                    .request_for(Vault::DIGEST_WINDOW as u64, upload_purpose(&self.source)),
            )
            .await?;
        self.stages.bind_event(&grant)?;
        Ok(Some(grant))
    }
    async fn read_file(&self, reservation: &Self::Reservation) -> Result<FileRead> {
        let hold = match reservation {
            Some(grant) => grant.hold(Vault::DIGEST_WINDOW as u64)?,
            None => Hold::default(),
        };
        let vault = self.vault.clone();
        let path = self.source.clone();
        self.stages
            .event(
                upload_purpose(&path),
                blocking_read_held(&self.tasks, hold, move |check| {
                    let stat = vault.file_stat(&path)?.ok_or(Error::StaleLocal)?;
                    let (hash, _) = vault.digest(&path, Some(stat), check)?;
                    Ok(FileRead::Ready(events::Content {
                        hash,
                        stat: Some(stat),
                    }))
                }),
            )
            .await
    }
}
impl EventHost for Run {
    type File = ();
    async fn observe(
        &self,
        attachment: &sync_runtime::operations::Attachment<crate::store::Store>,
        path: String,
        change: Change,
        _: Option<()>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Outcome> {
        let source = path.clone();
        attachment
            .observe(self.engine.event_gate(), path, change, check, |store| {
                let io = LocalIo {
                    run: self.clone(),
                    source,
                    edits: sync_runtime::realtime::LocalEdits::new(None),
                    stages: LocalStages::new(self.live.stages.as_ref(), local::now),
                    store: store.clone(),
                };
                Ok((store, io, true))
            })
            .await
    }
    fn record(&self, _: &QueuedEvent<'_>) -> Result<()> {
        Ok(())
    }
    fn notify(&self) -> Result<()> {
        self.engine.local_changed(self)
    }
    fn notify_note_edit(&self, elapsed_ms: f64) -> Result<()> {
        self.engine.note_edited(self, elapsed_ms)
    }
}
impl Run {
    pub(super) fn watch_files(&self) -> Result<()> {
        let (send, mut recv) = tokio::sync::mpsc::channel(1);
        let root = self.vault.path("")?;
        let base = root.clone();
        let pending = Arc::new(Mutex::new(Changes::default()));
        let observed = pending.clone();
        let mut watcher = RecommendedWatcher::new(
            move |event| {
                if observed
                    .lock()
                    .expect("watch queue poisoned")
                    .add(&base, event)
                {
                    let _ = send.try_send(());
                }
            },
            Config::default().with_follow_symlinks(false),
        )
        .map_err(|e| invalid(&e.to_string()))?;
        watcher
            .watch(&root, RecursiveMode::Recursive)
            .map_err(|e| invalid(&e.to_string()))?;
        self.watcher.replace(Some(watcher));
        let weak = Rc::downgrade(&self.0);
        self.tasks.spawn(async move {
            while recv.recv().await.is_some() {
                tokio::time::sleep(Duration::from_millis(100)).await;
                while recv.try_recv().is_ok() {}
                let Some(session) = weak.upgrade() else { break };
                let run = Run(session);
                if run.watcher.borrow().is_none() {
                    break;
                }
                let changes = std::mem::take(&mut *pending.lock().expect("watch queue poisoned"));
                if let Err(e) = run.apply_events(changes).await {
                    use sync_runtime::scheduler::errors::FailureHost;
                    let _ = run.surface(&e);
                }
            }
        });
        Ok(())
    }
    async fn apply_events(&self, changes: Changes) -> Result<()> {
        if changes.rescan {
            return self.engine.request_reconcile(self).await;
        }
        // Keep a batch together while the watcher submits its paths in order.
        let received = changes
            .last_modified
            .filter(|_| changes.modified.len() == 1);
        for path in changes.modified {
            if self.watcher.borrow().is_none() {
                break;
            }
            let change = Modified {
                received,
                stages: LocalStages::new(self.live.stages.as_ref(), local::now),
                run: self.clone(),
                path,
            };
            if let Err(error) = submit(self.clone(), change)?.await {
                if matches!(error, Error::StaleLocal) {
                    return self.engine.request_reconcile(self).await;
                }
                return Err(error);
            }
        }
        Ok(())
    }
}
