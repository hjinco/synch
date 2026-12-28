use super::*;

#[derive(Clone)]
pub(super) enum DeviceRules {
    RegularFiles,
    WithConfig,
    WithoutMainSettings,
    WithoutPdf,
    WithoutFolder(&'static str),
    WithoutPattern(&'static str),
}

impl DeviceRules {
    pub(super) fn build(self) -> Rc<operations::FileSelection> {
        let mut rules = crate::test_support::rules(matches!(
            self,
            Self::WithConfig | Self::WithoutMainSettings
        ));
        rules.vault_config_rules.main_settings = !matches!(self, Self::WithoutMainSettings);
        rules.file_rules.include_other_files = true;
        rules.file_rules.include_pdf = !matches!(self, Self::WithoutPdf);
        if let Self::WithoutFolder(folder) = self {
            rules.file_rules.excluded_folders.push(folder.into());
        }
        if let Self::WithoutPattern(pattern) = self {
            rules.file_rules.excluded_patterns.push(pattern.into());
        }
        Rc::new(operations::FileSelection::new(rules))
    }
}

impl Device {
    pub(super) fn replace_rules(&self, rules: DeviceRules) {
        self.disk()
            .identity
            .as_ref()
            .unwrap()
            .rules
            .replace(rules.build());
    }

    pub(super) fn select(&self, rules: DeviceRules) {
        self.replace_rules(rules);
        self.engine.core.invalidate();
    }

    pub(crate) async fn rename(&self, from: &str, to: &str) {
        {
            let mut files = self.disk().writer.files.borrow_mut();
            let bytes = files.remove(from).unwrap();
            assert!(files.insert(to.into(), bytes).is_none());
        }
        self.scan().await.unwrap();
    }

    pub(super) async fn publish(&self, path: &str, body: &str) {
        self.edit(path, body).await;
        assert_eq!(self.push().await.unwrap().mutations_pushed, 1);
    }

    pub(super) async fn remove(&self, path: &str) {
        self.disk().writer.files.borrow_mut().remove(path).unwrap();
        self.scan().await.unwrap();
    }

    pub(super) fn copies(&self) -> Vec<String> {
        let mut copies: Vec<_> = self
            .disk()
            .writer
            .files
            .borrow()
            .iter()
            .filter(|(p, _)| crate::rules::conflict_original(p).is_some())
            .map(|(_, b)| String::from_utf8(b.clone()).unwrap())
            .collect();
        copies.sort();
        copies
    }
}

const PDF: &str = "report.pdf";
const ARCHIVE: &str = "Archive/a.md";

#[test]
fn excluded_remote_changes_preserve_local_edits_until_inclusion() {
    async {
        for deleted in [false, true] {
            let (a, b) = pair();
            a.publish(PDF, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let id = b.vault.owner(PDF).await.unwrap().unwrap().entry_id;
            b.select(DeviceRules::WithoutPdf);
            b.edit(PDF, "local edit").await;
            if deleted {
                a.remove(PDF).await;
                a.push().await.unwrap();
            } else {
                a.publish(PDF, "remote edit").await;
            }
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.vault.cursor.get(), 2);
            assert_eq!(b.vault.selection.markers.borrow()[0].revision, 2);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert_eq!(b.disk().text(PDF).as_deref(), Some("local edit"));
            assert_eq!(b.vault.trace.downloads.borrow().len(), 1);
            b.select(DeviceRules::RegularFiles);
            b.scan().await.unwrap();
            assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 1);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(
                b.disk().text(PDF).as_deref(),
                (!deleted).then_some("remote edit")
            );
            assert_eq!(b.copies(), ["local edit"]);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert!(b.vault.selection.markers.borrow().is_empty());
        }
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn excluded_pending_edits_and_deletes_are_rediscovered_on_inclusion() {
    async {
        for deleted in [false, true] {
            let (a, b) = pair();
            a.publish(PDF, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let id = b.vault.owner(PDF).await.unwrap().unwrap().entry_id;
            if deleted {
                b.remove(PDF).await;
            } else {
                b.edit(PDF, "edited").await;
            }
            let op = if deleted { "delete" } else { "upsert" };
            assert_eq!(b.disk().state(&id)["dirty"]["op"], op);
            b.select(DeviceRules::WithoutPdf);
            b.push().await.unwrap();
            assert_eq!(a.remote.uploads.get(), 1);
            assert_eq!(a.remote.cursor.get(), 1);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            b.select(DeviceRules::RegularFiles);
            b.scan().await.unwrap();
            let row = b.disk().state(&id);
            assert_eq!(row["dirty"]["op"], op);
            assert_eq!(row["dirty"]["baseRevision"], 1);
        }
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn first_inclusion_preserves_a_local_namesake_and_invalidates_the_marker_scan() {
    async {
        let (a, b) = pair();
        b.select(DeviceRules::WithoutPdf);
        a.publish(PDF, "initial").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        a.publish(PDF, "remote").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.vault.trace.downloads.borrow().is_empty());
        assert_eq!(b.vault.selection.markers.borrow().len(), 1);
        assert_eq!(b.vault.selection.markers.borrow()[0].revision, 2);
        let scans = b.vault.selection.scans.get();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.selection.scans.get(), scans);
        b.disk().put(PDF, "my file");
        b.select(DeviceRules::RegularFiles);
        // Connection setup must notice the newly included file even at the latest cursor.
        b.start_connected().await.unwrap();
        assert!(b.vault.selection.scans.get() > scans);
        assert!(b.vault.selection.markers.borrow().is_empty());
        assert_eq!(b.disk().text(PDF).as_deref(), Some("remote"));
        assert_eq!(b.copies(), ["my file"]);
        assert!(b.vault.mutations().await.unwrap().is_empty());
    }
    .now_or_never()
    .unwrap()
}

// V2 releases the remote path on exclusion, retaining the local file and
// a marker. Its replacement can arrive before the folder is included again.
async fn archived() -> (Device, Device, String) {
    let (a, b) = pair();
    b.select(DeviceRules::WithoutFolder("Archive"));
    a.publish("a.md", "base").await;
    b.pull(PullMode::Scheduled).await.unwrap();
    let id = b.vault.owner("a.md").await.unwrap().unwrap().entry_id;
    a.rename("a.md", ARCHIVE).await;
    a.publish(ARCHIVE, "archived").await;
    b.pull(PullMode::Scheduled).await.unwrap();
    assert_eq!(b.vault.selection.markers.borrow()[0].entry_id, id);
    assert_eq!(b.disk().text("a.md").as_deref(), Some("base"));
    assert_eq!(b.disk().text(ARCHIVE), None);
    (a, b, id)
}

#[test]
fn v2_returning_move_clears_the_marker_and_deduplicates_matching_drafts() {
    async {
        for destination in [None, Some("remote"), Some("independent local file")] {
            let (a, b, id) = archived().await;
            b.edit("a.md", "local source edit").await;
            if let Some(body) = destination {
                b.edit("b.md", body).await;
            }
            let pending = b.disk().state(&id)["dirty"].clone();
            assert_eq!(pending["baseRevision"], 1);
            if destination.is_none() {
                let uploads = a.remote.uploads.get();
                b.push().await.unwrap();
                assert_eq!(a.remote.uploads.get(), uploads);
                assert_eq!(b.disk().state(&id)["dirty"], pending);
            }
            a.rename(ARCHIVE, "b.md").await;
            a.publish("b.md", "remote").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("b.md").as_deref(), Some("remote"));
            let mut expected = vec!["local source edit"];
            if destination == Some("independent local file") {
                expected.insert(0, "independent local file");
            }
            assert_eq!(b.copies(), expected);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert!(b.vault.selection.markers.borrow().is_empty());
        }
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn v2_released_path_binds_to_the_replacement_before_reinclusion() {
    async {
        enum Edit {
            Unchanged,
            Queued,
            Unobserved,
        }
        for edit in [Edit::Unchanged, Edit::Queued, Edit::Unobserved] {
            let (a, b, id) = archived().await;
            match edit {
                Edit::Unchanged => {}
                Edit::Queued => b.edit("a.md", "local edit").await,
                Edit::Unobserved => b.disk().put("a.md", "local edit"),
            }
            a.publish("a.md", "replacement").await;
            let owner = a.vault.owner("a.md").await.unwrap().unwrap().entry_id;
            assert_ne!(owner, id);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(
                b.vault.owner("a.md").await.unwrap().unwrap().entry_id,
                owner
            );
            assert_eq!(b.disk().text("a.md").as_deref(), Some("replacement"));
            b.select(DeviceRules::RegularFiles);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(ARCHIVE).as_deref(), Some("archived"));
            assert_eq!(b.disk().text("a.md").as_deref(), Some("replacement"));
            assert_eq!(b.vault.owner(ARCHIVE).await.unwrap().unwrap().entry_id, id);
            assert!(b.vault.selection.markers.borrow().is_empty());
            if matches!(edit, Edit::Unchanged) {
                assert!(b.copies().is_empty());
            } else {
                assert_eq!(b.copies(), ["local edit"]);
            }
        }
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn v2_move_onto_a_released_path_preserves_both_local_copies() {
    async {
        let (a, b, archived_id) = archived().await;
        a.publish("b.md", "second").await;
        let second = a.entry_id("b.md").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        b.edit("a.md", "phone edit A").await;
        b.edit("b.md", "phone edit B").await;
        a.rename("b.md", "a.md").await;
        a.publish("a.md", "replacement").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("a.md").as_deref(), Some("replacement"));
        assert_eq!(b.entry_id("a.md").await, second);
        assert_eq!(b.vault.selection.markers.borrow()[0].entry_id, archived_id);
        assert_eq!(b.copies(), ["phone edit A", "phone edit B"]);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn reattachment_or_rule_invalidation_during_read_or_upload_prevents_commit() {
    for (reattach, reading) in [(false, false), (true, false), (false, true), (true, true)] {
        async {
            let (a, _) = pair();
            a.edit(PATH, "local").await;
            let id = a.entry_id(PATH).await;
            let pending = a.disk().state(&id)["dirty"].clone();
            let gate = if reading {
                &a.reading
            } else {
                &a.remote.upload_gate
            };
            gate.close();
            let mut push = Box::pin(a.push());
            assert!(push.as_mut().now_or_never().is_none());
            let expected = if reattach {
                let store = a.engine.detach_store().unwrap();
                a.engine.set_store(store, Default::default());
                "store changed"
            } else {
                a.select(DeviceRules::WithoutPdf);
                "rules changed"
            };
            gate.open();
            assert_eq!(push.await.err().as_deref(), Some(expected));
            assert_eq!(a.remote.uploads.get(), usize::from(!reading));
            assert_eq!(a.remote.cursor.get(), 0);
            assert_eq!(a.cursor(), 0);
            assert_eq!(a.disk().state(&id)["dirty"], pending);
        }
        .now_or_never()
        .unwrap()
    }
}
