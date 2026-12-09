use super::*;
use crate::{
    blob::Verified,
    coordinator::{Resources, Store},
    local_fixture::{Result, row},
    mutation::Row,
    rules::{ConfigRules, FileRules},
    store::EntryRow,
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

#[derive(Default)]
struct Vault {
    state: Coordinator,
    disabled: Cell<bool>,
    dirty: Cell<bool>,
    deleted: Cell<bool>,
    present: Cell<bool>,
    downloads: Cell<usize>,
    writes: Cell<usize>,
    during_download: Cell<Option<fn(&Vault)>>,
    fail_write: Cell<bool>,
    create_collision: Cell<bool>,
}

impl Store for Vault {
    type Error = &'static str;
    async fn owner(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    async fn path(&self, _: &str) -> Result<Option<String>> {
        Ok(None)
    }
    fn stale(&self) -> Self::Error {
        "stale"
    }
    fn changed(&self, error: &&'static str) -> bool {
        *error == "stale"
    }
}

impl config::Vault for Vault {
    type Owners = Self;
    type Bytes = ();
    type Suppression = ();
    fn owners(&self) -> &Self {
        self
    }
    fn rules(&self) -> Result<Rc<PathRules>> {
        Ok(Rc::new(rules(!self.disabled.get())))
    }
    async fn list(&self) -> Result<Vec<(String, Option<String>)>> {
        Ok(vec![
            ("a".into(), Some(PATH.into())),
            (
                "reserved".into(),
                Some(".obsidian/themes/test/.git/config".into()),
            ),
        ])
    }
    async fn remote(&self, id: &str) -> Result<Option<EntryRow>> {
        assert_eq!(id, "a");
        Ok(Some(EntryRow {
            entry_id: id.into(),
            path: Some(PATH.into()),
            revision: 2,
            deleted: self.deleted.get(),
            blob_id: Some("blob-a".into()),
            hash: Some("same".into()),
            updated_at: 3.,
            local_mtime: Some(10.),
            local_size: Some(5.),
        }))
    }
    async fn dirty(&self, _: &str) -> Result<bool> {
        Ok(self.dirty.get())
    }
    async fn local(&self, id: &str) -> Result<Option<Row>> {
        Ok(Some(Row {
            deleted: !self.present.get(),
            ..row(id, PATH, None)
        }))
    }
    async fn current(&self, id: &str) -> Result<Option<Row>> {
        Ok(Some(row(id, PATH, Some(1))))
    }
    async fn download(&self, _: &EntryRow, _: &str) -> Result<Verified<()>> {
        self.downloads.set(self.downloads.get() + 1);
        if let Some(change) = self.during_download.take() {
            change(self)
        }
        Ok(Verified {
            bytes: (),
            hash: "same".into(),
            ciphertext: Some(()),
        })
    }
    fn suppress(&self, path: &str) -> Result<()> {
        assert_eq!(path, PATH);
        Ok(())
    }
    async fn remove(&self, _: &str) -> Result<()> {
        assert!(self.deleted.get());
        Ok(())
    }
    async fn create(&self, _: &str, _: &()) -> Result<bool> {
        assert!(!self.present.get());
        Ok(!self.create_collision.get())
    }
    async fn write(&self, _: &str, _: &()) -> Result<()> {
        assert!(self.present.get());
        Ok(())
    }
    async fn commit(&self, row: EntryRow, ciphertext: Option<()>) -> Result<()> {
        assert_eq!(ciphertext.is_none(), self.deleted.get());
        assert_eq!(row.blob_id.is_none(), self.deleted.get());
        assert_eq!((row.local_mtime, row.local_size), (None, None));
        self.writes.set(self.writes.get() + 1);
        if self.fail_write.get() {
            Err("stale")
        } else {
            Ok(())
        }
    }
}
impl Vault {
    fn apply(&self, automatic: bool) -> Result<usize> {
        config::apply(&self.state, self, automatic.then(|| vec!["a".into()]))
            .now_or_never()
            .unwrap()
    }
}

#[test]
fn automatic_only_fills_missing_files_while_manual_can_update_or_delete() {
    let v = Vault::default();
    assert_eq!(v.apply(true), Ok(1));
    v.present.set(true);
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.apply(false), Ok(1));
    v.present.set(false);
    v.deleted.set(true);
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.apply(false), Ok(1));
    assert_eq!(v.downloads.get(), 2);
    assert_eq!(v.writes.get(), 3);
}

#[test]
fn a_file_created_during_restore_keeps_its_entry_and_merge_base() {
    let v = Vault::default();
    v.create_collision.set(true);
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.writes.get(), 0);
}

#[test]
fn rechecks_rules_after_download() {
    let v = Vault::default();
    v.during_download.set(Some(|v| v.disabled.set(true)));
    assert_eq!(v.apply(false), Ok(0));
    assert_eq!(v.downloads.get(), 1);
    assert_eq!(v.writes.get(), 0);
}

#[test]
fn concurrent_edit_invalidates_download_and_retry_observes_dirty_entry() {
    let v = Vault::default();
    v.during_download.set(Some(|v| {
        let keys = Resources {
            entries: vec!["a".into()],
            paths: vec![PATH.into()],
        };
        let _guard = v.state.acquire(&keys, &[]).now_or_never().unwrap().unwrap();
        v.dirty.set(true);
    }));
    assert_eq!(v.apply(true), Ok(0));
    assert_eq!(v.downloads.get(), 1);
    assert_eq!(v.writes.get(), 0);
}

#[test]
fn never_replays_a_partial_install() {
    let v = Vault::default();
    v.fail_write.set(true);
    assert_eq!(v.apply(false), Err("stale"));
    assert_eq!(v.writes.get(), 1);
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
