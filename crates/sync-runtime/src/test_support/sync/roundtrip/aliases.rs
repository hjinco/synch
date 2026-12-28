//! The vault index can retain a spelling that differs from the directory on disk.
//! A folded match is only a candidate. The host confirms identity separately.
use super::*;
use crate::local::events::Change;
use selection::DeviceRules;
use sync_rules::{Exclusion, path_alias_key};

#[derive(Default)]
pub(crate) struct Spellings {
    alias: RefCell<Option<(String, String)>>,
    pub(super) unlisted: RefCell<HashSet<String>>,
    pub(super) lookup: Gate,
    resolving: Gate,
}
impl Spellings {
    pub(super) fn reopen_into(&self, fresh: &Self) {
        fresh.alias.replace(self.alias.borrow().clone());
        fresh.unlisted.replace(self.unlisted.borrow().clone());
    }

    fn map(&self, indexed: &str, stored: &str) {
        assert_eq!(path_alias_key(indexed), path_alias_key(stored));
        self.alias.replace(Some((indexed.into(), stored.into())));
    }

    // Resolve the existing parent even when the leaf has already disappeared.
    fn stored(&self, path: &str) -> String {
        if let Some((from, to)) = self.alias.borrow().as_ref()
            && let Some(rest) = path.strip_prefix(from)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            return format!("{to}{rest}");
        }
        path.into()
    }

    pub(super) async fn resolve(&self, path: &str) -> Result<String> {
        self.resolving.wait().await;
        Ok(self.stored(path))
    }

    pub(crate) fn same(&self, a: &str, b: &str) -> bool {
        a == b || self.stored(a) == self.stored(b)
    }
}

impl Spellings {
    pub(crate) fn existing(&self, files: &disk::Files, path: &str) -> Option<String> {
        let files = files.borrow();
        if files.contains_key(path) {
            return Some(path.into());
        }
        self.alias.borrow().as_ref()?;
        files.keys().find(|name| self.same(path, name)).cloned()
    }
}

impl Disk {
    pub(crate) fn indexed_path(&self, path: &str) -> Option<String> {
        self.spellings.existing(&self.writer.files, path)
    }

    pub(crate) async fn alias(&self, path: &str) -> Result<Exclusion> {
        let Some(identity) = &self.identity else {
            return Ok(Exclusion::Rule(false));
        };
        session::FileSelection::resolve_alias(
            path,
            || Ok(identity.rules.borrow().clone()),
            async || self.spellings.resolve(path).await,
        )
        .await
    }
}

const NOTE: &str = "archive/note.md";

#[test]
fn scan_and_delayed_watcher_use_the_stored_folder_spelling() {
    for rule in [
        DeviceRules::WithoutFolder("Archive"),
        DeviceRules::WithoutPattern("Archive/*.md"),
    ] {
        for excluded in [false, true] {
            async {
                let (a, _) = pair();
                a.select(rule.clone());
                if excluded {
                    a.disk().spellings.map("archive", "Archive");
                }
                // An excluded storage spelling must be filtered before opening the file.
                if excluded {
                    a.disk().gates.scan_read.close();
                }
                a.edit(NOTE, "private").await;
                a.disk().gates.scan_read.open();
                assert_eq!(
                    a.vault.mutations().await.unwrap().len(),
                    usize::from(!excluded)
                );
                if excluded {
                    a.notify(NOTE, Change::Modify).await;
                    assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
                    a.push().await.unwrap();
                    assert_eq!(a.upload_reads.get(), 0);
                    assert_eq!(a.remote.cursor.get(), 0);
                    a.scan().await.unwrap();
                    assert!(a.vault.mutations().await.unwrap().is_empty());
                    assert_eq!(a.disk().text(NOTE).as_deref(), Some("private"));
                }
            }
            .now_or_never()
            .unwrap()
        }
    }
}

#[test]
fn missing_children_of_an_excluded_alias_are_protected_in_both_directions() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, "original").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id(NOTE).await;
        b.disk().writer.files.borrow_mut().remove(NOTE);
        b.disk().spellings.map("archive", "Archive");
        b.select(DeviceRules::WithoutFolder("Archive"));
        b.scan().await.unwrap();
        assert!(b.vault.mutations().await.unwrap().is_empty());
        a.publish("archive/new/photo.md", "new").await;
        b.sync().await.unwrap();
        assert_eq!(b.disk().state(&id)["remote"]["deleted"], false);
        assert_eq!(b.vault.trace.downloads.borrow().len(), 1);
        let new_id = a.entry_id("archive/new/photo.md").await;
        assert_eq!(b.vault.selection.markers.borrow()[0].entry_id, new_id);
        assert_eq!(b.disk().text("archive/new/photo.md"), None);
        assert_eq!(b.cursor(), 2);
        assert_eq!(a.remote.cursor.get(), 2);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn an_excluded_remote_delete_replays_after_rule_or_directory_change_without_a_new_cursor() {
    for rule in [
        DeviceRules::WithoutFolder("Archive"),
        DeviceRules::WithoutPattern("Archive/**"),
    ] {
        for change_rules in [false, true] {
            async {
                let (a, b) = pair();
                a.publish(NOTE, "original").await;
                b.pull(PullMode::Scheduled).await.unwrap();
                let id = b.entry_id(NOTE).await;
                b.disk().spellings.map("archive", "Archive");
                b.select(rule.clone());
                b.scan().await.unwrap();
                a.remove(NOTE).await;
                a.push().await.unwrap();
                b.pull(PullMode::Scheduled).await.unwrap();
                assert_eq!(b.cursor(), 2);
                assert_eq!(b.disk().text(NOTE).as_deref(), Some("original"));
                assert_eq!(b.vault.selection.markers.borrow()[0].revision, 2);
                if change_rules {
                    b.select(DeviceRules::RegularFiles)
                } else {
                    b.disk().spellings.alias.take();
                }
                b.pull(PullMode::Scheduled).await.unwrap();
                assert_eq!(b.cursor(), 2);
                assert!(b.vault.selection.markers.borrow().is_empty());
                assert_eq!(b.disk().state(&id)["remote"]["revision"], 2);
                assert_eq!(b.disk().state(&id)["remote"]["deleted"], true);
                assert_eq!(b.disk().text(NOTE), None);
            }
            .now_or_never()
            .unwrap()
        }
    }
}

#[test]
fn resolving_an_excluded_folder_during_delete_defers_only_that_entry() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, "private").await;
        a.publish("other.md", "public").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = a.entry_id(NOTE).await;
        a.select(DeviceRules::WithoutFolder("Archive"));
        a.disk().writer.files.borrow_mut().clear();
        a.scan().await.unwrap();
        assert_eq!(a.vault.mutations().await.unwrap().len(), 2);
        let paths = &a.disk().spellings;
        paths.lookup.close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        paths.map("archive", "Archive");
        paths.lookup.open();
        assert_eq!(push.await.unwrap().mutations_pushed, 1);
        assert_eq!(a.disk().state(&id)["dirty"]["op"], "delete");
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("other.md"), None);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("private"));
        paths.alias.take();
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE), None);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_folder_excluded_during_upload_keeps_the_edit_pending_without_committing() {
    async {
        let (a, _) = pair();
        a.select(DeviceRules::WithoutFolder("Archive"));
        a.edit(NOTE, "private").await;
        let id = a.entry_id(NOTE).await;
        let pending = a.disk().state(&id)["dirty"].clone();
        a.remote.upload_gate.close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        a.disk().spellings.map("archive", "Archive");
        a.remote.upload_gate.open();
        assert_eq!(push.await.unwrap().mutations_pushed, 0);
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.remote.cursor.get(), 0);
        assert_eq!(a.disk().state(&id)["dirty"], pending);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_restored_unlisted_file_is_requeued_while_the_other_delete_commits() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, "base").await;
        a.publish("gone.md", "gone").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = a.entry_id(NOTE).await;
        a.disk().writer.files.borrow_mut().clear();
        a.scan().await.unwrap();
        assert_eq!(a.vault.mutations().await.unwrap().len(), 2);
        let paths = &a.disk().spellings;
        paths.lookup.close();
        let mut push = Box::pin(a.sync());
        assert!(push.as_mut().now_or_never().is_none());
        paths.unlisted.borrow_mut().insert(NOTE.into());
        a.disk().put(NOTE, "restored");
        paths.lookup.open();
        push.await.unwrap();
        assert_eq!(a.disk().state(&id)["remote"]["revision"], 2);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("restored"));
        assert_eq!(b.disk().text("gone.md"), None);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_reused_delete_path_requires_confirmed_identity_even_when_spellings_fold_together() {
    check_reused_path("note.md", "Note.md");
    check_reused_path("cafe\u{301}.md", "Café.md");
}

fn check_reused_path(original: &str, alternate: &str) {
    enum Owner {
        Exact,
        Alias,
        Distinct,
    }
    for owner in [Owner::Exact, Owner::Alias, Owner::Distinct] {
        let other = if matches!(owner, Owner::Exact) {
            original
        } else {
            alternate
        };
        let distinct = matches!(owner, Owner::Distinct);
        async {
            let (a, _) = pair();
            a.publish(original, "old").await;
            let id = a.entry_id(original).await;
            a.remove(original).await;
            a.disk().put(other, "replacement");
            let row = sync_vault_store::Row {
                entry_id: "other".into(),
                path: Some(other.into()),
                blob_id: Some("other".into()),
                hash: Some(disk::hash(b"replacement")),
                ..Default::default()
            };
            store::run(a.disk().tables(), Op::ApplyLocal(row))
                .await
                .unwrap();
            if matches!(owner, Owner::Alias) {
                a.disk().spellings.map(original, other);
            }
            if distinct {
                a.disk().put(original, "restored");
            }
            a.sync().await.unwrap();
            assert_eq!(a.entry_id(other).await, "other");
            assert_eq!(a.disk().text(other).as_deref(), Some("replacement"));
            let remote = &a.disk().state(&id)["remote"];
            assert_eq!(remote["revision"], 2);
            assert_eq!(remote["deleted"], !distinct);
            if distinct {
                assert_eq!(remote["hash"], disk::hash(b"restored"));
            }
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn a_rule_change_while_resolving_the_folder_uses_the_latest_selection() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, "included").await;
        b.select(DeviceRules::WithoutFolder("Archive"));
        let paths = &b.disk().spellings;
        paths.map("archive", "Archive");
        paths.resolving.close();
        let mut pull = Box::pin(b.pull(PullMode::Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        b.replace_rules(DeviceRules::RegularFiles);
        paths.resolving.open();
        pull.await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("included"));
        assert!(b.vault.selection.markers.borrow().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_decomposed_folder_is_excluded_only_when_storage_confirms_the_alias() {
    for rule in [
        DeviceRules::WithoutFolder("Café"),
        DeviceRules::WithoutPattern("Caf?/note.md"),
    ] {
        const FOLDER: &str = "cafe\u{301}";
        const PATH: &str = "cafe\u{301}/note.md";
        async {
            let (a, b) = pair();
            a.publish(PATH, "remote").await;
            b.select(rule.clone());
            b.disk().spellings.map(FOLDER, "Café");
            b.pull(PullMode::Scheduled).await.unwrap();
            assert!(b.vault.trace.downloads.borrow().is_empty());
            assert_eq!(b.vault.selection.markers.borrow()[0].revision, 1);

            // A distinct directory with the same key is eligible under its original name.
            b.disk().spellings.alias.take();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert!(b.vault.selection.markers.borrow().is_empty());
            assert_eq!(b.disk().text(PATH).as_deref(), Some("remote"));
            assert_eq!(b.disk().text("Café/note.md"), None);
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn interrupted_download_recovers_the_directory_spelling_with_and_without_siblings() {
    for shared in [false, true] {
        crate::test_support::run_ready(async {
            let (a, mut b) = pair();
            let destination = "Archive/note.md";
            a.publish(NOTE, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let id = b.entry_id(NOTE).await;
            if shared {
                b.disk().put("archive/sibling.md", "sibling");
            }
            b.disk().spellings.map("Archive", "archive");
            a.disk().writer.files.borrow_mut().remove(NOTE);
            a.disk().put(destination, "remote");
            a.notify(
                destination,
                Change::Rename {
                    old_path: NOTE.into(),
                    from_included: true,
                    has_file: true,
                },
            )
            .await;
            a.push().await.unwrap();
            // The full write landed, but its acknowledgement was lost.
            b.engine.set_recording(true);
            b.disk().fail.truncate_write.set(Some("remote".len()));
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "interrupted write"
            );
            assert!(b.disk().journals.borrow().contains_key(&id));
            use sync_trace::evidence::{
                Detail,
                pull::{Effect, Method, ResultKind},
            };
            let log = b.engine.snapshot_trace().unwrap();
            let moves = crate::analysis::evidence(&log)
                .filter(|(_, e)| e.detail == Detail::Effect(Effect::Write(Method::Move)))
                .count();
            assert_eq!(moves, usize::from(!shared));
            assert!(
                crate::analysis::evidence(&log)
                    .any(|(_, e)| e.detail == Detail::Effect(Effect::Written(ResultKind::Unknown)))
            );
            b.restart();
            // Inspect replay before another server page can change the stored paths.
            b.recover().await.unwrap();
            assert_eq!(b.cursor(), 1);
            let physical = if shared { NOTE } else { destination };
            assert_eq!(b.disk().text(physical).as_deref(), Some("remote"));
            assert_eq!(
                b.disk().text("archive/sibling.md").as_deref(),
                shared.then_some("sibling")
            );
            assert_eq!(
                b.disk().writer.files.borrow().len(),
                1 + usize::from(shared)
            );
            let state = b.disk().state(&id);
            assert_eq!(state["local"]["path"], physical);
            assert_eq!(state["remote"]["path"], destination);
            assert_eq!(state["remote"]["revision"], 2);
            assert!(b.disk().journals.borrow().is_empty());
            assert!(b.vault.mutations().await.unwrap().is_empty());
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().state(&id), state);
            assert_eq!(b.cursor(), 2);
        });
    }
}

#[test]
fn case_only_remote_rename_keeps_the_entry_without_a_conflict_or_upload() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.publish("note.md", "base").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id("note.md").await;
        b.disk().spellings.map("Note.md", "note.md");
        a.rename("note.md", "Note.md").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.entry_id("Note.md").await, id);
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 2);
        assert_eq!(b.disk().text("Note.md").as_deref(), Some("base"));
        assert_eq!(b.disk().writer.files.borrow().len(), 1);
        assert!(b.disk().trace.conflicts.borrow().is_empty());
        assert_eq!(b.push().await.unwrap().mutations_pushed, 0);
    });
}
