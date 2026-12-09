mod config_restore;
use super::*;
use crate::{
    local_fixture::Result,
    rules::{ConfigRules, FileRules},
};
use futures_util::FutureExt;

const PATH: &str = ".obsidian/app.json";

fn rules(enabled: bool) -> PathRules {
    PathRules {
        config_dir: ".obsidian".into(),
        file_rules: FileRules {
            include_images: false,
            include_audio: false,
            include_videos: false,
            include_pdf: false,
            include_other_files: false,
            excluded_folders: vec![],
            included_hidden_folders: vec![],
        },
        vault_config_rules: ConfigRules {
            enabled,
            main_settings: true,
            appearance: false,
            themes_and_snippets: true,
            hotkeys: false,
            core_plugin_list: false,
            core_plugin_data: false,
            community_plugin_list: false,
            community_plugin_files: false,
            community_plugin_data: false,
        },
    }
}

#[derive(Default)]
struct Host {
    ops: Operations,
    scans: Cell<usize>,
    invalidate_during_scan: Cell<bool>,
    detach_on_rules_read: Cell<bool>,
    enabled: Cell<bool>,
    requested: Cell<bool>,
}

impl Runtime for Rc<Host> {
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
    async fn scan(&self) -> Result<()> {
        self.scans.set(self.scans.get() + 1);
        let version = self.ops.version();
        if self.invalidate_during_scan.replace(false) {
            self.ops.invalidate();
        }
        self.ops.finish_scan(version, vec![]);
        Ok(())
    }
    async fn recover(&self) -> Result<()> {
        Ok(())
    }
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize> {
        assert!(ids.is_none());
        Err("offline")
    }
}

impl FileHost for Rc<Host> {
    type Resolver = ();
    fn operations(&self) -> &Operations {
        &self.ops
    }
    fn fold(path: &str) -> String {
        path.to_lowercase()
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
    let ensure = || host.ops.ensure_scanned(&host).now_or_never().unwrap();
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
    let ops = Operations::default();
    let events = RefCell::new(vec![]);
    let recover = async || {
        events.borrow_mut().push("recover");
        Ok(())
    };
    let first = ops.local.reserve().run(false, recover, async || {
        events.borrow_mut().push("edit");
        Err::<(), _>("failed")
    });
    let canceled = ops.local.reserve();
    let mut rename = Box::pin(ops.local.reserve().run(true, recover, async || {
        events.borrow_mut().push("rename");
        Ok(())
    }));
    assert!(ops.local.busy());
    assert!(rename.as_mut().now_or_never().is_none());
    drop(canceled);
    assert_eq!(first.now_or_never(), Some(Err("failed")));
    assert_eq!(rename.now_or_never(), Some(Ok(())));
    assert!(!ops.local.busy());
    assert_eq!(*events.borrow(), ["recover", "edit", "rename", "recover"]);
}

#[test]
fn alias_checks_use_host_folding_and_uploads_respect_managed_settings() {
    let mut policy = rules(false);
    policy.file_rules.excluded_folders.push("Private".into());
    let selection = FileSelection::new(policy);
    let fold = str::to_lowercase;
    assert_eq!(
        selection.alias_exclusion("Private/note.md", fold),
        Some(true)
    );
    assert_eq!(selection.alias_exclusion("private/note.md", fold), None);
    assert_eq!(
        selection.alias_exclusion("privately/note.md", fold),
        Some(false)
    );
    assert!(selection.excludes_upload(PATH, false));
    assert!(!selection.excludes_upload("Private/note.md", false));
    assert!(selection.excludes_upload("Private/note.md", true));
}

#[test]
fn waiting_covers_only_work_already_submitted() {
    let queue = queue::SerialQueue::default();
    let first = queue.reserve();
    let mut wait = Box::pin(queue.reserve().wait());
    let later = queue.reserve();
    assert!(wait.as_mut().now_or_never().is_none());
    drop(first);
    assert!(wait.now_or_never().is_some());
    assert!(queue.busy());
    drop(later);
    assert!(!queue.busy());
}

#[test]
fn late_progress_cannot_replace_a_newer_count_or_cross_attachments() {
    use crate::test_support::Gate;
    for reattach in [false, true] {
        let ops = Operations::default();
        let session = SessionResources::<(), ()>::default();
        let gate = Gate::default();
        gate.close();
        let published = RefCell::new(vec![]);
        let publish = |n| {
            published.borrow_mut().push(n);
            Ok::<_, &str>(())
        };
        let mut old = std::pin::pin!(session.refresh(
            &ops,
            async || {
                gate.wait().await;
                Ok(9)
            },
            publish
        ));
        assert!(old.as_mut().now_or_never().is_none());
        if reattach {
            ops.change_store();
        } else {
            session
                .refresh(&ops, async || Ok(3), publish)
                .now_or_never()
                .unwrap()
                .unwrap();
        }
        gate.open();
        old.now_or_never().unwrap().unwrap();
        assert_eq!(published.take(), if reattach { vec![] } else { vec![3] });
    }
}

#[test]
fn failed_activity_finishes_reporting_and_preserves_the_work_error() {
    use crate::diagnostics::activity::Kind;
    let session = SessionResources::<(), ()>::default();
    let events = RefCell::new(vec![]);
    let result = session
        .activity(
            Kind::Local,
            async |_| Err::<(), _>("scan failed"),
            |next| {
                assert!(next.is_none());
                events.borrow_mut().push("finish");
                Err("publish failed")
            },
            async || {
                events.borrow_mut().push("refresh");
                Err("refresh failed")
            },
        )
        .now_or_never()
        .unwrap();
    assert_eq!(result, Err("scan failed"));
    assert_eq!(events.take(), ["finish", "refresh"]);
}

#[test]
fn replay_is_shared_only_until_the_store_changes_and_failed_work_can_retry() {
    let host = Rc::new(Host::default());
    let session = SessionResources::<(), _>::default();
    let calls = Rc::new(Cell::new(0));
    let replay = || {
        let operation = FileOperation::new(&host, true);
        let count = calls.clone();
        session
            .replay(
                &operation,
                async move |_| {
                    count.set(count.get() + 1);
                    if count.get() == 1 {
                        Err("interrupted")
                    } else {
                        Ok(true)
                    }
                },
                |work| Rc::new(RefCell::new(Some(work))),
                async |task| {
                    let work = task.take();
                    match work {
                        Some(work) => work.await,
                        None => Ok(()),
                    }
                },
            )
            .now_or_never()
            .unwrap()
    };
    assert_eq!(replay(), Err("interrupted"));
    assert_eq!(replay(), Ok(()));
    assert_eq!(replay(), Ok(()));
    assert_eq!(calls.get(), 2);
    host.ops.change_store();
    assert_eq!(replay(), Ok(()));
    assert_eq!(calls.get(), 3);
}
