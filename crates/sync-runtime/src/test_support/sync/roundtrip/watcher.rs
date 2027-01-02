//! Each notification reads its own path after the coordinator admits it.
use super::*;
use crate::{
    execution::mutation::Writer,
    local::{
        Paths,
        events::{self, Change, Events, Observer, dispatch},
    },
};

struct Watch<'a> {
    disk: &'a Disk,
    path: &'a str,
}

impl Writer for Watch<'_> {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn uuid(&self) -> Result<String> {
        self.disk.uuid()
    }
    fn now(&self) -> f64 {
        self.disk.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: sync_content::Context<'_>,
    ) -> Result<String> {
        self.disk.gates.event_encrypt.wait().await;
        self.disk.encrypt(path, hash, context).await
    }
}
impl Paths for Watch<'_> {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Paths::same(&self.disk, a, b).await
    }
    async fn decrypt(&self, p: &sync_vault_store::Pending) -> Result<String> {
        self.disk.decrypt(p).await
    }
}
impl Events for Watch<'_> {
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>> {
        self.disk.local_at(path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output> {
        self.disk.query(q).await
    }
    async fn commit(&self, op: Op) -> Result<()> {
        self.disk.gates.event_commit.wait().await;
        self.disk.commit(op).await
    }
}
impl Observer for Watch<'_> {
    type Reservation = ();
    async fn reserve(&self, _: f64) -> Result<()> {
        Ok(())
    }
    async fn read_file(&self, _: &()) -> Result<events::FileRead> {
        self.disk.gates.event_read.wait().await;
        Ok(events::FileRead::Ready(events::Content {
            hash: disk::hash(&self.disk.writer.files.borrow()[self.path]),
            stat: self.disk.stat_for(self.path),
        }))
    }
}
impl Device {
    pub(crate) async fn notify(&self, path: &str, change: Change) {
        self.queue_event(path, change).await.unwrap();
    }
    async fn observe_change(&self, path: &str, change: Change) -> Result<events::Outcome> {
        let version = self.engine.session.file_version();
        self.observe_checked(&self.engine.attachment()?, path, change, &|| {
            version.check_host(&self, "local work")
        })
        .await
    }
    async fn observe_checked(
        &self,
        attachment: &session::Attachment<Rc<Vault>>,
        path: &str,
        change: Change,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<events::Outcome> {
        let disk = &attachment.store.disk;
        events::observe(
            attachment.state.clone(),
            Owners(attachment.store.as_ref()),
            Watch { disk, path },
            path.into(),
            change,
            events::Observation {
                local_only: false,
                gate: &disk.gate,
                check,
            },
        )
        .await
    }
    pub(super) fn queue_event(
        &self,
        path: &str,
        change: Change,
    ) -> impl Future<Output = Result<&'static str>> {
        crate::session::events::submit(self, Incoming(path.into(), change)).unwrap()
    }
}

struct Incoming(String, Change);
impl dispatch::Source for Incoming {
    type Error = String;
    type File = ();
    fn kind(&self) -> Result<dispatch::Kind> {
        use dispatch::Kind;
        Ok(match self.1 {
            Change::Create => Kind::Create,
            Change::Modify => Kind::Modify,
            Change::Delete => Kind::Delete,
            Change::Rename { .. } => Kind::Rename,
        })
    }
    fn current(&self) -> Result<bool> {
        Ok(true)
    }
    fn path(&self) -> Result<String> {
        Ok(self.0.clone())
    }
    fn file(&self) {}
    fn rename(&self) -> Result<dispatch::Rename<()>> {
        let Change::Rename {
            old_path,
            from_included,
            has_file,
        } = &self.1
        else {
            unreachable!()
        };
        Ok(dispatch::Rename {
            old_path: old_path.clone(),
            from_included: *from_included,
            file: has_file.then_some(()),
        })
    }
    async fn inspect(&self) -> Result<dispatch::Inspection<()>> {
        unreachable!("typed file events need no inspection")
    }
}
impl crate::session::events::EventHost for &Device {
    type File = ();
    async fn observe(
        &self,
        attachment: &session::Attachment<Rc<Vault>>,
        path: String,
        change: Change,
        _: Option<()>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<events::Outcome> {
        self.observe_checked(attachment, &path, change, check).await
    }
    fn notify(&self) -> Result<()> {
        self.engine.session.scheduler.notify_local(*self)
    }
}

#[test]
fn delete_waits_for_rename_to_assign_the_destination_owner() {
    async {
        let (a, b) = pair();
        a.edit("note.md", "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id("note.md").await;
        b.disk().writer.files.borrow_mut().remove("note.md");
        b.disk().put("renamed.md", "base");
        b.disk().gates.event_commit.close();
        // Bypass the serial event queue to test the coordinator's path locks directly.
        let mut rename = Box::pin(b.observe_change(
            "renamed.md",
            Change::Rename {
                old_path: "note.md".into(),
                from_included: true,
                has_file: true,
            },
        ));
        assert!(rename.as_mut().now_or_never().is_none());
        b.disk().writer.files.borrow_mut().remove("renamed.md");
        let mut delete = Box::pin(b.observe_change("renamed.md", Change::Delete));
        assert!(delete.as_mut().now_or_never().is_none());
        b.disk().gates.event_commit.open();
        rename.await.unwrap();
        delete.await.unwrap();
        let state = b.disk().state(&id);
        assert_eq!(state["local"]["deleted"], true);
        assert!(state["local"]["path"].is_null());
        assert_eq!(state["dirty"]["op"], "delete");
        assert_eq!(state["dirty"]["baseRevision"], 1);
        let pending: sync_vault_store::Pending =
            serde_json::from_value(state["dirty"].clone()).unwrap();
        assert_eq!(b.disk().decrypt(&pending).await.unwrap(), "renamed.md");
        assert_eq!(b.vault.mutations().await.unwrap().len(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn flush_waits_for_the_watcher_transaction() {
    async {
        let (a, _) = pair();
        a.disk().put("note.md", "new");
        a.disk().gates.event_commit.close();
        let mut edit = Box::pin(a.queue_event("note.md", Change::Create));
        assert!(edit.as_mut().now_or_never().is_none());
        assert!(a.engine.session.scheduler.local.busy());
        let mut flush = Box::pin(a.engine.session.scheduler.flush_and_wait(&a));
        assert!(flush.as_mut().now_or_never().is_none());
        a.disk().gates.event_commit.open();
        assert_eq!(edit.await.unwrap(), "queued");
        flush.await.unwrap();
        assert!(!a.engine.session.scheduler.local.busy());
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn watcher_reads_after_scan_and_discards_work_on_reattachment() {
    use session::queue_scan;
    for reattach in [false, true] {
        async {
            let (a, b) = pair();
            a.engine.set_recording(true);
            a.disk().put("note.md", "old");
            a.disk().gates.scan_read.close();
            let mut scan = Box::pin(queue_scan(&a).unwrap());
            assert!(scan.as_mut().now_or_never().is_none());
            a.touch();
            a.disk().put("note.md", "new");
            let mut edit = Box::pin(a.queue_event("note.md", Change::Modify));
            assert!(edit.as_mut().now_or_never().is_none());
            assert!(a.vault.mutations().await.unwrap().is_empty());
            if reattach {
                let store = a.engine.detach_store().unwrap();
                a.engine.set_store(store, Default::default());
            }
            a.disk().gates.scan_read.open();
            if reattach {
                assert!(scan.await.is_err());
                assert!(edit.await.unwrap_err().contains("store changed"));
                assert!(a.vault.mutations().await.unwrap().is_empty());
                queue_scan(&a).unwrap().await.unwrap();
            } else {
                scan.await.unwrap();
                assert_eq!(edit.await.unwrap(), "queued");
            }
            let trace = a.engine.snapshot_trace().unwrap();
            let events = crate::analysis::evidence(&trace)
                .map(|(_, e)| e.detail)
                .collect::<Vec<_>>();
            use sync_trace::evidence::{Detail::Local as L, Local::*};
            assert!(events.iter().any(|e| matches!(e, L(Received(_)))));
            assert!(events.iter().any(|e| matches!(e, L(Hash { .. }))));
            assert!(events.iter().any(|e| matches!(e, L(Scanned { .. }))));
            assert_eq!(
                events.iter().any(|e| matches!(e, L(Resolved(_)))),
                !reattach
            );
            assert!(
                events
                    .iter()
                    .any(|e| matches!(e, L(Write { scan: true, .. })))
            );
            check_local_trace(trace);
            let id = a.entry_id("note.md").await;
            assert_eq!(a.disk().state(&id)["dirty"]["hash"], disk::hash(b"new"));
            assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("note.md").as_deref(), Some("new"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn binary_creation_and_deletion_round_trip_through_encrypted_watcher_mutations() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        let path = "Attachments/image.bin";
        let bytes = vec![137, 80, 78, 71, 13, 10, 26, 10, 0, 255];
        let hash = disk::hash(&bytes);
        a.disk()
            .writer
            .files
            .borrow_mut()
            .insert(path.into(), bytes.clone());
        a.notify(path, Change::Create).await;
        let id = a.entry_id(path).await;
        let state = a.disk().state(&id);
        assert_eq!(state["local"]["hash"], hash);
        assert_eq!(state["dirty"]["hash"], hash);
        assert!(state["dirty"]["blobId"].is_string());
        let pending = a.vault.dirty(&id).await.unwrap().unwrap();
        let metadata = a.vault.pending_metadata(&pending).await.unwrap();
        assert_eq!(metadata.path, path);
        assert_eq!(metadata.hash, Some(hash.clone()));
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.disk().writer.files.borrow()[path], bytes);
        assert_eq!(b.disk().state(&id)["remote"]["hash"], hash);

        b.disk().writer.files.borrow_mut().remove(path);
        b.notify(path, Change::Delete).await;
        let state = b.disk().state(&id);
        assert_eq!(state["local"]["deleted"], true);
        assert_eq!(state["dirty"]["op"], "delete");
        assert_eq!(state["dirty"]["baseRevision"], 1);
        assert!(state["dirty"]["mutationId"].is_string());
        for key in ["path", "blobId", "hash", "localMtime", "localSize"] {
            assert_eq!(state["local"].get(key), Some(&Value::Null));
        }
        b.restart();
        let pending = b.vault.dirty(&id).await.unwrap().unwrap();
        let metadata = b.vault.pending_metadata(&pending).await.unwrap();
        assert_eq!(metadata.path, path);
        assert_eq!(metadata.hash, None);
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert!(!a.disk().writer.files.borrow().contains_key(path));
        assert_eq!(a.disk().state(&id)["remote"]["deleted"], true);
        assert_eq!(a.cursor(), 2);
    });
}

#[test]
fn remote_write_ignores_its_echo_but_the_next_edit_reaches_the_other_device() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        let path = "note.md";
        a.publish(path, "remote").await;
        b.disk().gates.installed.close();
        let mut pull = Box::pin(b.pull(PullMode::Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        assert_eq!(b.disk().text(path).as_deref(), Some("remote"));
        // The observer sees suppression immediately. Dispatch also waits for journal recovery.
        assert!(matches!(
            b.observe_change(path, Change::Modify).await.unwrap(),
            events::Outcome {
                decision: events::Decision::Suppressed,
                ..
            }
        ));
        let mut echo = Box::pin(b.queue_event(path, Change::Modify));
        assert!(echo.as_mut().now_or_never().is_none());
        b.disk().gates.installed.open();
        let (pulled, observed) = futures_util::future::join(pull, echo).await;
        pulled.unwrap();
        assert_eq!(observed.unwrap(), "ignored");
        assert!(b.vault.mutations().await.unwrap().is_empty());
        let id = b.entry_id(path).await;
        b.touch();
        b.disk().put(path, "local");
        assert_eq!(b.queue_event(path, Change::Modify).await.unwrap(), "queued");
        assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 1);
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.entry_id(path).await, id);
        assert_eq!(a.disk().text(path).as_deref(), Some("local"));
    });
}

#[test]
fn stale_watcher_writes_leave_the_previous_base_for_the_next_scan() {
    #[derive(Clone, Copy, Debug)]
    enum Stage {
        Read,
        Edit,
        Rename,
        Delete,
    }
    for reattach in [false, true] {
        for stage in [Stage::Read, Stage::Edit, Stage::Rename, Stage::Delete] {
            crate::test_support::run_ready(async {
                let (a, b) = pair();
                a.publish("note.md", "original").await;
                b.pull(PullMode::Scheduled).await.unwrap();
                let id = a.entry_id("note.md").await;
                let before = a.disk().state(&id);
                a.touch();
                let (path, change) = match stage {
                    Stage::Read | Stage::Edit => {
                        a.disk().put("note.md", "edited");
                        ("note.md", Change::Modify)
                    }
                    Stage::Rename => {
                        a.disk().writer.files.borrow_mut().remove("note.md");
                        a.disk().put("moved.md", "original");
                        (
                            "moved.md",
                            Change::Rename {
                                old_path: "note.md".into(),
                                from_included: true,
                                has_file: true,
                            },
                        )
                    }
                    Stage::Delete => {
                        a.disk().writer.files.borrow_mut().remove("note.md");
                        ("note.md", Change::Delete)
                    }
                };
                let gate = if matches!(stage, Stage::Read) {
                    &a.disk().gates.event_read
                } else {
                    &a.disk().gates.event_encrypt
                };
                gate.close();
                let mut edit = Box::pin(a.queue_event(path, change));
                assert!(edit.as_mut().now_or_never().is_none(), "{stage:?}");
                let error = invalidate(&a, reattach);
                gate.open();
                assert_eq!(edit.await.unwrap_err(), error, "{stage:?}");
                assert_eq!(a.disk().state(&id), before);
                a.scan().await.unwrap();
                assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
                b.pull(PullMode::Scheduled).await.unwrap();
                assert_eq!(b.disk().text("note.md"), a.disk().text("note.md"));
                assert_eq!(b.disk().text("moved.md"), a.disk().text("moved.md"));
                assert_eq!(b.disk().state(&id)["remote"]["revision"], 2);
                assert!(b.copies().is_empty());
            });
        }
    }
}

fn check_local_trace(trace: sync_trace::Trace) {
    use sync_trace::archive::Segment;
    let mut segment = crate::test_support::trace_segment(trace, 1);
    segment.manifest.client = [0; 3];
    let segment = Segment::decode(&segment.encode().unwrap()).unwrap();
    let coverage = crate::analysis::analyze(&segment, 0, true);
    assert_eq!(coverage.local.status, "matched", "{coverage:?}");
    assert_eq!(coverage.watcher, "observed");
    assert!(coverage.local.decisions >= 2);
    crate::driver::replay(&segment.trace).unwrap();
}

#[test]
fn trace_follows_a_same_stat_save_and_distinguishes_a_reused_name() {
    use sync_trace::evidence::{Comparison, Decision, Detail, Local, Write};
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        let original = "secret-name.md";
        let renamed = "secret-next.md";
        a.engine.set_recording(true);
        a.disk().put(original, "old");
        a.notify(original, Change::Create).await;
        a.notify(original, Change::Modify).await;
        let before = a.disk().stat_for(original).unwrap();
        a.disk().put(original, "new");
        assert_eq!(a.disk().stat_for(original).unwrap().mtime, before.mtime);
        a.notify(original, Change::Modify).await;
        a.disk().writer.files.borrow_mut().remove(original);
        a.disk().put(renamed, "new");
        a.notify(
            renamed,
            Change::Rename {
                old_path: original.into(),
                from_included: true,
                has_file: true,
            },
        )
        .await;
        a.disk().put(original, "replacement");
        a.notify(original, Change::Create).await;
        a.scan().await.unwrap();
        let trace = a.engine.snapshot_trace().unwrap();
        let events = crate::analysis::evidence(&trace)
            .map(|(_, e)| e)
            .collect::<Vec<_>>();
        assert!(events.iter().any(|e| matches!(
            e.detail,
            Detail::Local(Local::Compare {
                same_content: false,
                same_stat: Some(true),
                result: Comparison::Edit,
                ..
            })
        )));
        assert!(events.iter().any(|e| matches!(
            e.detail,
            Detail::Local(Local::Result {
                decision: Decision::AlreadyRecorded,
                schedules: false
            })
        )));
        let writes: Vec<_> = events
            .iter()
            .filter(|e| {
                matches!(
                    e.detail,
                    Detail::Local(Local::Write {
                        change: Write::QueueUpsert,
                        ..
                    })
                )
            })
            .collect();
        assert!(writes.len() >= 4, "{events:?}");
        let first = writes[0];
        assert!(first.file.is_some() && first.path.is_some() && first.edit.is_some());
        assert_eq!(first.file, writes[1].file);
        assert_ne!(first.edit, writes[1].edit);
        assert_eq!(first.file, writes[2].file);
        assert_ne!(first.path, writes[2].path);
        let rename = events
            .iter()
            .find(|e| matches!(e.detail, Detail::Local(Local::RenameFrom { .. })))
            .unwrap();
        let before = events
            .iter()
            .filter(|e| {
                e.cause == rename.cause
                    && e.file == first.file
                    && matches!(e.detail, Detail::Local(Local::Baseline { .. }))
            })
            .collect::<Vec<_>>();
        assert!(!before.is_empty());
        assert!(before.iter().all(|e| e.path == first.path));
        assert_eq!(rename.path, first.path);
        assert_eq!(first.path, writes[3].path);
        assert_ne!(first.file, writes[3].file);
        let json = serde_json::to_string(&trace).unwrap();
        for private in [
            original,
            renamed,
            &a.entry_id(original).await,
            &disk::hash(b"new"),
        ] {
            assert!(!json.contains(private));
        }
        check_local_trace(trace);
    });
}
