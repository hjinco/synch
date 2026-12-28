mod config_restore;
mod events;
mod local_work;
use super::*;
use crate::{local_fixture::Result, test_support::rules};
use futures_util::FutureExt;

const PATH: &str = ".obsidian/app.json";

#[derive(Default)]
struct Host {
    ops: SessionState,
    events: RefCell<Vec<&'static str>>,
    detach_on_observe: Cell<bool>,
    detach_during_scan: Cell<bool>,
    fail_scan: Cell<bool>,
    fail_status: Cell<bool>,
    scans: Cell<usize>,
    invalidate_during_scan: Cell<bool>,
    detach_on_rules_read: Cell<bool>,
    enabled: Cell<bool>,
    requested: Cell<bool>,
}

impl Host {
    async fn scan(&self) -> Result<()> {
        self.scans.set(self.scans.get() + 1);
        let version = self.ops.version();
        if self.invalidate_during_scan.replace(false) {
            self.ops.invalidate();
        }
        if self.detach_during_scan.get() {
            self.ops.change_store();
        }
        self.ops.finish_scan(version, vec![]);
        Ok(())
    }
}

impl RulesHost for Rc<Host> {
    type Error = &'static str;
    fn current_rules(&self) -> Result<Rc<FileSelection>> {
        if self.detach_on_rules_read.replace(false) {
            self.ops.change_store();
        }
        Ok(Rc::new(FileSelection::new(rules(self.enabled.get()))))
    }
    fn changed(&self) -> Self::Error {
        "rules changed"
    }
    fn store_changed(&self, _: &str) -> Self::Error {
        "store changed"
    }

    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize> {
        assert!(ids.is_none());
        Err("offline")
    }
}

impl FileHost for Rc<Host> {
    type Resolver = ();
    fn session_state(&self) -> &SessionState {
        &self.ops
    }
    fn resolver(&self) -> Option<()> {
        None
    }
    async fn resolve(_: (), _: &str) -> Result<String> {
        unreachable!()
    }
}

#[test]
fn push_stops_before_cursor_read_if_authorization_outlives_the_attachment() {
    let host = Rc::new(Host::default());
    let work = FileOperation::new(&host, true);
    let result = work
        .prepare_push(
            async || {
                host.ops.change_store();
                Ok("vault")
            },
            async || panic!("stale authorization must not read the cursor"),
        )
        .now_or_never()
        .unwrap();
    assert_eq!(result, Err("store changed"));
}

#[test]
fn invalidation_during_cursor_read_rejects_the_prepared_upload() {
    let host = Rc::new(Host::default());
    let work = FileOperation::new(&host, true);
    let result = work
        .prepare_push(
            async || Ok("vault"),
            async || {
                host.ops.invalidate();
                Ok(7)
            },
        )
        .now_or_never()
        .unwrap();
    assert_eq!(result, Err("rules changed"));
    assert_eq!(work.upload("note.md"), Err("rules changed"));
    FileOperation::new(&host, true).upload("note.md").unwrap();
}

#[test]
fn upload_rechecks_the_attachment_after_reading_live_settings() {
    let host = Rc::new(Host::default());
    let work = FileOperation::new(&host, true);
    host.detach_on_rules_read.set(true);
    assert_eq!(work.upload("note.md"), Err("store changed"));
}

#[test]
fn marker_results_cannot_cross_a_rule_change_or_reattachment() {
    let host = Rc::new(Host::default());
    let selection = || FileOperation::new(&host, true).selection();
    selection().remember(false);
    assert!(selection().needs_scan());
    host.ops.invalidate();
    selection().remember(false);
    assert!(!selection().needs_scan());
    host.ops.invalidate();
    assert!(selection().needs_scan());
    let old = selection();
    host.ops.change_store();
    old.remember(false);
    assert!(selection().needs_scan());
}

#[test]
fn session_reuses_only_successful_cache_creation_and_releases_it_on_drop() {
    let resources = SessionResources::<String, ()>::default();
    assert_eq!(resources.retry_cache(|| Err("closed")), Err("closed"));
    let cache = resources
        .retry_cache(|| Ok::<_, ()>("ciphertext".into()))
        .unwrap();
    let next = resources
        .retry_cache::<()>(|| panic!("cache already open"))
        .unwrap();
    assert!(Rc::ptr_eq(&cache, &next));
    let weak = Rc::downgrade(&cache);
    drop((cache, next));
    assert!(weak.upgrade().is_some());
    drop(resources);
    assert!(weak.upgrade().is_none());
}

#[test]
fn invalidated_scan_cannot_authorize_work() {
    let host = Rc::new(Host::default());
    let ensure = || {
        host.ops
            .ensure_scanned(|| host.changed(), async || host.scan().await)
            .now_or_never()
            .unwrap()
    };
    host.ops.invalidate();
    host.invalidate_during_scan.set(true);
    assert_eq!(ensure(), Err("rules changed"));
    ensure().unwrap();
    ensure().unwrap();
    assert_eq!(host.scans.get(), 2);
}

#[test]
fn restore_acknowledges_only_the_scan_that_scheduled_it() {
    let host = Rc::new(Host::default());
    host.enabled.set(true);
    let ops = &host.ops;
    let scan = || {
        ops.finish_scan(
            0,
            vec![("a".into(), PATH.into()), ("b".into(), "ignored".into())],
        )
    };
    scan();
    ops.after_pull(&rules(true), async |ids| {
        assert_eq!(ids, ["a"]);
        scan();
        Ok::<_, ()>(())
    })
    .now_or_never()
    .unwrap()
    .unwrap();
    assert!(ops.pending_config(&host).unwrap());
    ops.after_pull(&rules(true), async |ids| {
        assert_eq!(ids, ["a"]);
        Ok::<_, ()>(())
    })
    .now_or_never()
    .unwrap()
    .unwrap();
    assert!(!ops.pending_config(&host).unwrap());
}

#[test]
fn failed_restore_retains_candidates_and_manual_retry_uses_live_rules() {
    let host = Rc::new(Host::default());
    host.ops.finish_scan(0, vec![("a".into(), PATH.into())]);
    assert_eq!(
        host.ops
            .after_pull(&rules(true), async |_| Err("offline"))
            .now_or_never(),
        Some(Err("offline"))
    );
    host.ops
        .after_pull(&rules(false), async |_| -> Result<()> {
            panic!("disabled")
        })
        .now_or_never()
        .unwrap()
        .unwrap();
    for enabled in [false, true] {
        host.enabled.set(enabled);
        assert_eq!(
            host.ops
                .reapply(&host, || {
                    host.requested.set(true);
                    Ok(())
                })
                .now_or_never(),
            Some(Err("offline"))
        );
        assert_eq!(host.requested.get(), enabled);
    }
}

#[test]
fn queue_preserves_submission_order_and_recovers_after_rename_even_after_a_failed_edit() {
    let host = Rc::new(Host::default());
    let queue = &host.ops.scheduler.local;
    let first = host.clone().local(false, async |h| {
        h.events.borrow_mut().push("edit");
        Err::<(), _>("failed")
    });
    let canceled = queue.reserve();
    let mut rename = Box::pin(host.clone().local(true, async |h| {
        h.events.borrow_mut().push("rename");
        Ok(())
    }));
    assert!(queue.busy());
    assert!(rename.as_mut().now_or_never().is_none());
    drop(canceled);
    assert_eq!(first.now_or_never(), Some(Err("failed")));
    assert_eq!(rename.now_or_never(), Some(Ok(())));
    assert!(!queue.busy());
    assert_eq!(
        host.events.take(),
        [
            "recover", "activity", "edit", "activity", "rename", "recover"
        ]
    );
}

#[test]
fn pattern_aliases_require_storage_confirmation_only_for_possible_matches() {
    let mut policy = rules(false);
    policy.file_rules.excluded_patterns =
        vec!["/Note.md".into(), "Work/*.md".into(), "Caf??.md".into()];
    let selection = FileSelection::new(policy);
    assert_eq!(selection.alias_exclusion("Note.md"), Some(true));
    assert_eq!(selection.alias_exclusion("note.md"), None);
    assert_eq!(selection.alias_exclusion("sub/note.md"), Some(false));
    assert_eq!(selection.alias_exclusion("work/a.md"), None);
    assert_eq!(selection.alias_exclusion("other/a.md"), Some(false));
    // The stored spelling may use an e followed by a combining accent.
    assert_eq!(selection.alias_exclusion("Café.md"), None);
}

#[test]
fn unrelated_unicode_paths_skip_storage_lookups() {
    let mut policy = rules(false);
    policy.file_rules.include_other_files = true;
    policy.file_rules.excluded_patterns = vec!["*.tmp".into(), "비공개/**".into()];
    let selection = FileSelection::new(policy);
    assert_eq!(selection.alias_exclusion("일기.md"), Some(false));
    assert_eq!(selection.alias_exclusion("notes/n.md"), Some(false));
    assert_eq!(selection.alias_exclusion("일기.TMP"), None);
    assert_eq!(selection.alias_exclusion("비공개/일기.md"), Some(true));
    assert_eq!(selection.alias_exclusion("비공개"), Some(true));
}

#[test]
fn alias_checks_use_shared_keys_and_uploads_respect_managed_settings() {
    let mut policy = rules(false);
    policy.file_rules.excluded_folders.push("Private".into());
    let selection = FileSelection::new(policy);
    assert_eq!(selection.alias_exclusion("Private/note.md"), Some(true));
    assert_eq!(selection.alias_exclusion("private/note.md"), None);
    assert_eq!(selection.alias_exclusion("privately/note.md"), Some(false));
    assert!(selection.excludes_upload(PATH, false));
    assert!(!selection.excludes_upload("Private/note.md", false));
    assert!(selection.excludes_upload("Private/note.md", true));
}

#[test]
fn replay_is_shared_only_until_the_store_changes_and_failed_work_can_retry() {
    let host = Rc::new(Host::default());
    let session = SessionResources::<(), _>::default();
    let calls = Rc::new(Cell::new(0));
    let mut executor = sync_native::Executor::default();
    let tasks = executor.tasks(|| "closed", |_| false);
    let mut replay = || {
        let operation = FileOperation::new(&host, true);
        let count = calls.clone();
        executor.run(session.replay(
            &operation,
            async move |_| {
                count.set(count.get() + 1);
                if count.get() == 1 {
                    Err("interrupted")
                } else {
                    Ok(true)
                }
            },
            &tasks,
        ))
    };
    assert_eq!(replay(), Err("interrupted"));
    assert_eq!(replay(), Ok(()));
    assert_eq!(replay(), Ok(()));
    assert_eq!(calls.get(), 2);
    host.ops.change_store();
    assert_eq!(replay(), Ok(()));
    assert_eq!(calls.get(), 3);
}

#[test]
fn dropping_the_first_replay_waiter_keeps_the_producer_alive() {
    let host = Rc::new(Host::default());
    let operation = FileOperation::new(&host, true);
    let session = SessionResources::<(), _>::default();
    let mut executor = sync_native::Executor::default();
    let tasks = executor.tasks(|| "closed", |_| false);
    let first = session.replay(&operation, async |_| Err("journal failed"), &tasks);
    assert!(first.now_or_never().is_none());
    let joined = session.replay(&operation, async |_| panic!("duplicate replay"), &tasks);
    assert_eq!(executor.run(joined), Err("journal failed"));
}

#[test]
fn shutdown_waits_for_a_detached_replay_before_releasing_the_store() {
    let host = Rc::new(Host::default());
    let operation = FileOperation::new(&host, true);
    let session = SessionResources::<(), _>::default();
    let mut executor = sync_native::Executor::default();
    let tasks = executor.tasks(|| "closed", |_| false);
    let replay = session.replay(&operation, async |_| Ok(true), &tasks);
    assert!(replay.now_or_never().is_none());
    let released = Cell::new(false);
    let mut shutdown = std::pin::pin!(host.ops.scheduler.shutdown(
        || async { Ok::<_, ()>(()) },
        async || {
            released.set(true);
            Ok(())
        },
    ));
    assert!(shutdown.as_mut().now_or_never().is_none());
    assert!(!released.get());
    executor.run(shutdown).unwrap();
    assert!(released.get());
}
