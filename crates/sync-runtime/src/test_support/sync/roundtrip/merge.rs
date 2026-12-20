use super::*;

const NOTE: &str = "Folder/note.md";
const BASE: &str = "Title\n\noriginal line\n";
const LOCAL: &str = "Title\n\nlocal line\n";
const REMOTE: &str = "Remote title\n\noriginal line\n";
const MERGED: &str = "Remote title\n\nlocal line\n";

async fn divergent(base: &str, local: &str, remote: &str) -> (Device, Device, String) {
    divergent_on(pair(), base, local, remote).await
}

async fn divergent_on(
    (a, b): (Device, Device),
    base: &str,
    local: &str,
    remote: &str,
) -> (Device, Device, String) {
    a.edit(NOTE, base).await;
    a.push().await.unwrap();
    b.pull(PullMode::Scheduled).await.unwrap();
    b.edit(NOTE, local).await;
    a.edit(NOTE, remote).await;
    a.push().await.unwrap();
    let id = b.vault.owner(NOTE).await.unwrap().unwrap().entry_id;
    (a, b, id)
}

#[test]
fn clean_merge_rebases_and_publishes_exact_utf8_bytes_under_a_one_byte_budget() {
    async {
        let base = "\u{feff}one\u{2028}two\u{2029}three\n";
        let local = "\u{feff}intro\none\u{2028}two\u{2029}three\n";
        let remote = "\u{feff}ONE\u{2028}two\u{2029}three\n";
        let merged = "\u{feff}intro\nONE\u{2028}two\u{2029}three\n";
        let remote_store = Rc::new(Remote::default());
        let devices = (
            Device::new("a", &remote_store),
            Device::with_budget("b", &remote_store, Some(1.)),
        );
        let (a, b, id) = divergent_on(devices, base, local, remote).await;
        b.vault.policy.prefer_remote.set(true);
        let reads = b.vault.policy.policy_reads.get();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.policy.policy_reads.get(), reads);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(merged));
        assert!(b.disk().trace.conflicts.borrow().is_empty());
        let state = b.disk().state(&id);
        let dirty = &state["dirty"];
        assert_eq!(state["remote"]["revision"], 2);
        assert_eq!(state["remote"]["hash"], disk::hash(remote.as_bytes()));
        assert_eq!(dirty["baseRevision"], 2);
        assert_eq!(dirty["baseBlobId"], state["remote"]["blobId"]);
        assert_eq!(dirty["baseHash"], state["remote"]["hash"]);
        assert_eq!(dirty["hash"], disk::hash(merged.as_bytes()));
        assert_eq!(state["local"]["hash"], dirty["hash"]);
        assert_eq!(state["local"]["blobId"], dirty["blobId"]);
        let base_id = dirty["baseBlobId"].as_str().unwrap();
        assert_eq!(
            b.disk().cached.borrow()[base_id].0,
            disk::hash(remote.as_bytes())
        );
        let uploads = a.remote.uploads.get();
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.remote.uploads.get(), uploads + 1);
        assert!(b.vault.mutations().await.unwrap().is_empty());
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 3);
        assert_eq!(b.disk().state(&id)["remote"]["blobId"], dirty["blobId"]);
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(merged));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_merge_write_preserves_the_original_edit() {
    async {
        let (_, b, id) = divergent(BASE, LOCAL, REMOTE).await;
        let before = b.disk().state(&id);
        b.disk().fail.write.set(Some(NOTE));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(LOCAL));
        assert_eq!(b.disk().state(&id), before);
        assert_eq!(b.vault.cursor.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
        assert!(b.disk().journals.borrow().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_rebase_restores_the_full_mutation_then_replays_the_installed_merge() {
    for blocked in [false, true] {
        async {
            let (_, b, id) = divergent(BASE, LOCAL, REMOTE).await;
            if blocked {
                let mut mutation = b.disk().state(&id)["dirty"].clone();
                mutation["status"] = json!("blocked");
                mutation["blockedReason"] = json!("file_too_large");
                mutation["blockedEncryptedSizeBytes"] = json!(1024);
                mutation["blockedMaxFileSizeBytes"] = json!(512);
                store::fixture::apply(
                    b.disk().tables(),
                    json!({"markDirty":{"mutation":mutation}}),
                )
                .unwrap();
            }
            let before = b.disk().state(&id);
            b.disk().fail.rebase.set(true);
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "rebase failed"
            );
            assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
            assert_eq!(b.disk().state(&id), before);
            assert_eq!(b.vault.cursor.get(), 1);
            assert!(b.disk().journals.borrow().contains_key(&id));
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.vault.cursor.get(), 2);
            assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 2);
            assert_eq!(
                b.disk().state(&id)["dirty"]["hash"],
                disk::hash(MERGED.as_bytes())
            );
            assert!(b.disk().journals.borrow().is_empty());
            assert!(b.disk().trace.conflicts.borrow().is_empty());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn interrupted_remote_text_preserves_partial_bytes_and_clears_the_included_edit() {
    async {
        let remote = "A\nb\nC\nd\ne\n";
        let partial = &remote[..remote.len() - 2];
        let (_, b, id) = divergent("a\nb\nc\nd\ne\n", "A\nb\nc\nd\ne\n", remote).await;
        b.disk().fail.truncate_write.set(Some(partial.len()));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(partial));
        assert!(matches!(
            b.disk().journals.borrow()[&id].intent,
            crate::recovery::host::Intent::Download(_)
        ));
        b.recover().await.unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(remote));
        let state = b.disk().state(&id);
        assert_eq!(state["remote"]["revision"], 2);
        assert_eq!(state["remote"]["hash"], disk::hash(remote.as_bytes()));
        assert!(state["dirty"].is_null());
        assert_eq!(b.disk().writer.files.borrow().len(), 2);
        let copy = b.disk().trace.conflicts.borrow()[0]
            .conflict_path
            .clone()
            .unwrap();
        assert_eq!(b.disk().text(&copy).as_deref(), Some(partial));
        assert_eq!(b.vault.cursor.get(), 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.cursor.get(), 2);
        assert!(b.vault.mutations().await.unwrap().is_empty());
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn a_save_after_planning_survives_revalidation_and_reaches_the_other_device() {
    async {
        let base = "one\ntwo\nthree\nfour\nfive\n";
        let remote = "ONE\ntwo\nTHREE\nfour\nfive\n";
        let merged = remote.replace("five", "FIVE");
        for local in [remote, "ONE\ntwo\nthree\nfour\nfive\n"] {
            let (a, b, id) = divergent(base, local, remote).await;
            b.disk()
                .edits
                .save_on_start
                .replace(Some(local.replace("five", "FIVE")));
            a.remote
                .expected_bases
                .borrow_mut()
                .insert(id.clone(), [2].into());
            a.remote.reply.close();
            let mut sync = Box::pin(b.sync());
            assert!(sync.as_mut().now_or_never().is_none());
            assert!(b.disk().edits.save_on_start.borrow().is_none());
            let pending = b.disk().state(&id)["dirty"].clone();
            assert_eq!(pending["baseRevision"], 2);
            assert_eq!(pending["baseHash"], disk::hash(remote.as_bytes()));
            assert_eq!(pending["hash"], disk::hash(merged.as_bytes()));
            a.remote.reply.open();
            sync.await.unwrap();
            assert!(b.disk().trace.conflicts.borrow().is_empty());
            assert_eq!(b.disk().text(NOTE).as_deref(), Some(merged.as_str()));
            assert!(b.disk().state(&id)["dirty"].is_null());
            assert!(a.remote.expected_bases.borrow()[&id].is_empty());
            assert_eq!(b.vault.cursor.get(), 3);
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(a.disk().text(NOTE).as_deref(), Some(merged.as_str()));
        }
    }
    .now_or_never()
    .unwrap()
}

// The global cursor covers the revision missing from this entry. A regular pull
// cannot repair it. Pause the targeted write so another device can commit.
async fn recover_stale(remote: &str, merge: bool) {
    let (a, b, id) = divergent(BASE, LOCAL, remote).await;
    let bases = if merge {
        VecDeque::from([1, 2])
    } else {
        VecDeque::from([1])
    };
    a.remote
        .expected_bases
        .borrow_mut()
        .insert(id.clone(), bases);
    b.vault.cursor.set(2);
    b.vault.trace.requests.borrow_mut().clear();
    b.vault.gates.write.close();
    let mut sync = Box::pin(b.sync());
    assert!(sync.as_mut().now_or_never().is_none());
    let requests = b.vault.trace.requests.borrow().clone();
    let targeted: Vec<_> = requests
        .iter()
        .filter(|r| r["entryIds"].is_array())
        .collect();
    let expected = json!({
        "sinceCursor": 0, "targetCursor": null, "after": null, "limit": 100, "entryIds": [id]
    });
    assert_eq!(targeted, [&expected]);
    a.edit("other.md", "unseen").await;
    a.push().await.unwrap();
    b.vault.gates.write.open();
    if merge {
        a.remote.reply.close();
        assert!(sync.as_mut().now_or_never().is_none());
        assert_eq!(b.vault.cursor.get(), 2);
        let state = b.disk().state(&id);
        let dirty = &state["dirty"];
        assert_eq!(dirty["baseRevision"], 2);
        assert_eq!(dirty["baseBlobId"], state["remote"]["blobId"]);
        assert_eq!(dirty["baseHash"], disk::hash(remote.as_bytes()));
        assert_eq!(dirty["hash"], disk::hash(MERGED.as_bytes()));
        assert_eq!(state["local"]["blobId"], dirty["blobId"]);
        let receipt = a.remote.receipts.borrow()[dirty["mutationId"].as_str().unwrap()]
            .0
            .clone();
        assert_eq!(receipt["entryId"], id);
        assert_eq!(receipt["baseRevision"], 2);
        assert_eq!(receipt["blobId"], dirty["blobId"]);
        a.remote.reply.open();
    }
    sync.await.unwrap();
    assert!(a.remote.expected_bases.borrow()[&id].is_empty());
    assert!(b.disk().state(&id)["dirty"].is_null());
    if merge {
        // The acknowledgement skips a cursor, so the scheduler must pull the gap.
        assert_eq!(b.vault.cursor.get(), 4);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 3);
        assert!(b.disk().trace.conflicts.borrow().is_empty());
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(MERGED));
    } else {
        assert_eq!(b.vault.cursor.get(), 2);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(remote));
        let copy = {
            let conflicts = b.disk().trace.conflicts.borrow();
            assert_eq!(conflicts.len(), 1);
            conflicts[0].conflict_path.clone().unwrap()
        };
        assert_eq!(b.disk().text(&copy).as_deref(), Some(LOCAL));
        b.pull(PullMode::Scheduled).await.unwrap();
    }
    assert_eq!(b.disk().text("other.md").as_deref(), Some("unseen"));
}

#[test]
fn targeted_merge_retries_the_rebased_edit_and_pulls_the_cursor_gap() {
    recover_stale(REMOTE, true).now_or_never().unwrap()
}

#[test]
fn targeted_conflict_preserves_both_edits_and_leaves_the_cursor_for_regular_pull() {
    recover_stale("Title\n\nconflicting remote line\n", false)
        .now_or_never()
        .unwrap()
}

#[test]
fn interrupted_merge_reopens_the_store_and_uploads_exactly_once() {
    use crate::recovery::host::Intent;
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Stop {
        BeforeWrite,
        AfterWrite,
        DuringCommit,
        AfterCommit,
        Watcher,
        LaterEdit,
    }
    use Stop::*;
    for stop in [
        BeforeWrite,
        AfterWrite,
        DuringCommit,
        AfterCommit,
        Watcher,
        LaterEdit,
    ] {
        async {
            let (a, mut b, id) = divergent(BASE, LOCAL, REMOTE).await;
            b.disk().trace.writes.borrow_mut().clear();
            match stop {
                BeforeWrite => b.disk().fail.write.set(Some(NOTE)),
                DuringCommit => b.disk().fail.interrupt_commit.set(true),
                AfterCommit => b.disk().fail.cleanup.set(Some("cleanup failed")),
                _ => b.disk().fail.rebase.set(true),
            }
            b.pull(PullMode::Scheduled)
                .await
                .expect_err("interrupted merge");
            assert_eq!(b.disk().tables.offline.get(), stop == DuringCommit);
            b.disk().tables.offline.set(false);
            b.disk().fail.interrupt_commit.set(false);
            let mutation = {
                let journals = b.disk().journals.borrow();
                let Intent::Merge(intent) = &journals[&id].intent else {
                    panic!("expected merge journal at {stop:?}")
                };
                assert_eq!(intent.source_hash, disk::hash(LOCAL.as_bytes()));
                intent.mutation.mutation_id.clone()
            };
            assert_eq!(
                b.disk().text(NOTE).unwrap(),
                if stop == BeforeWrite { LOCAL } else { MERGED }
            );
            let expected = if stop == LaterEdit {
                format!("{MERGED}later edit\n")
            } else {
                MERGED.to_owned()
            };
            if stop == LaterEdit {
                b.disk().put(NOTE, &expected);
            }
            if stop == Watcher {
                b.notify(NOTE, crate::local::events::Change::Modify).await;
            }
            b.restart();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text(NOTE).unwrap(), expected, "{stop:?}");
            assert!(b.disk().journals.borrow().is_empty());
            let state = b.disk().state(&id);
            assert_eq!(state["dirty"]["baseRevision"], 2);
            assert_eq!(state["dirty"]["hash"], disk::hash(expected.as_bytes()));
            if !matches!(stop, BeforeWrite | LaterEdit) {
                assert_eq!(state["dirty"]["mutationId"], mutation);
                assert_eq!(b.disk().trace.writes.borrow().len(), 1);
            }
            a.remote
                .expected_bases
                .borrow_mut()
                .insert(id.clone(), [2].into());
            assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
            assert_eq!(b.push().await.unwrap().mutations_pushed, 0);
            assert!(b.vault.mutations().await.unwrap().is_empty());
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(a.disk().text(NOTE).unwrap(), expected);
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn changes_after_a_failed_merge_commit_survive_replay_and_the_next_page() {
    use crate::local::events::Change;
    #[derive(Clone, Copy, PartialEq, Debug)]
    enum After {
        Edit,
        Rename,
        Delete,
        Folder,
    }
    for after in [After::Edit, After::Rename, After::Delete, After::Folder] {
        async {
            let (a, mut b, id) = divergent(BASE, LOCAL, REMOTE).await;
            b.disk().fail.rebase.set(true);
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "rebase failed"
            );
            assert_eq!(b.disk().text(NOTE).unwrap(), MERGED);
            b.disk().writer.files.borrow_mut().remove(NOTE);
            match after {
                After::Edit => {
                    b.disk().put(NOTE, "later edit");
                    b.notify(NOTE, Change::Modify).await;
                }
                After::Rename => {
                    b.disk().put("moved.md", MERGED);
                    b.notify(
                        "moved.md",
                        Change::Rename {
                            old_path: NOTE.into(),
                            from_included: true,
                            has_file: true,
                        },
                    )
                    .await;
                }
                After::Delete => b.notify(NOTE, Change::Delete).await,
                After::Folder => b.disk().put("Folder/note.md/child.md", "child"),
            }
            b.restart();
            b.vault.policy.prefer_remote.set(true);
            // Replay without seeing the remote revision again, then fetch it with a later edit.
            b.recover().await.unwrap();
            assert!(b.disk().journals.borrow().is_empty());
            a.edit("other.md", "other").await;
            a.push().await.unwrap();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.cursor(), 3);
            assert_eq!(b.disk().text("other.md").as_deref(), Some("other"));
            assert!(b.disk().journals.borrow().is_empty());
            assert!(b.disk().trace.conflicts.borrow().is_empty());
            let state = b.disk().state(&id);
            assert_eq!(state["dirty"]["baseRevision"], 2, "{after:?}");
            if after != After::Edit {
                assert!(b.disk().text(NOTE).is_none());
            }
            if after == After::Folder {
                assert_eq!(
                    b.disk().text("Folder/note.md/child.md").as_deref(),
                    Some("child")
                );
            }
            if matches!(after, After::Delete | After::Folder) {
                assert_eq!(state["dirty"]["op"], "delete");
                assert!(state["local"]["path"].is_null());
            }
            b.push().await.unwrap();
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(
                a.disk().text(NOTE).as_deref(),
                (after == After::Edit).then_some("later edit")
            );
            assert_eq!(
                a.disk().text("moved.md").as_deref(),
                (after == After::Rename).then_some(MERGED)
            );
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn a_file_replacing_the_parent_moves_the_recovered_merge_to_the_surviving_directory() {
    async {
        let path = "parent/notes/note.md";
        let (a, b) = pair();
        a.edit(path, BASE).await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id(path).await;
        b.edit(path, LOCAL).await;
        a.edit(path, REMOTE).await;
        a.push().await.unwrap();
        b.disk().fail.write.set(Some(path));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        b.disk().writer.files.borrow_mut().remove(path);
        b.disk().put("parent/notes", "replacement");
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(
            b.disk().text("parent/notes").as_deref(),
            Some("replacement")
        );
        assert_eq!(
            b.disk()
                .text("parent/note.sync-conflict-20260102-030405.md")
                .as_deref(),
            Some(MERGED)
        );
        assert_eq!(b.disk().writer.files.borrow().len(), 2);
        let state = b.disk().state(&id);
        assert_eq!(state["dirty"]["op"], "delete");
        assert_eq!(state["dirty"]["baseRevision"], 2);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn replay_repairs_the_renamed_partial_download_before_uploading_it() {
    async {
        let (a, mut b) = pair();
        a.edit(NOTE, BASE).await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let id = b.entry_id(NOTE).await;
        a.edit(NOTE, REMOTE).await;
        a.push().await.unwrap();
        b.disk().fail.truncate_write.set(Some(REMOTE.len() - 2));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        let partial = b.disk().writer.files.borrow_mut().remove(NOTE).unwrap();
        assert_eq!(partial, &REMOTE.as_bytes()[..REMOTE.len() - 2]);
        b.disk()
            .writer
            .files
            .borrow_mut()
            .insert("renamed.md".into(), partial);
        b.notify(
            "renamed.md",
            crate::local::events::Change::Rename {
                old_path: NOTE.into(),
                from_included: true,
                has_file: true,
            },
        )
        .await;
        b.restart();
        b.recover().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.disk().text(NOTE).is_none());
        assert_eq!(b.disk().text("renamed.md").as_deref(), Some(REMOTE));
        let state = b.disk().state(&id);
        assert_eq!(state["local"]["path"], "renamed.md");
        assert_eq!(state["dirty"]["op"], "upsert");
        assert_eq!(state["dirty"]["baseRevision"], 2);
        assert_eq!(state["dirty"]["hash"], disk::hash(REMOTE.as_bytes()));
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text("renamed.md").as_deref(), Some(REMOTE));
    }
    .now_or_never()
    .unwrap()
}

async fn change_source_during_copy(b: &Device, bytes: &[u8]) -> Result<()> {
    let disk = b.disk();
    disk.gates.copy_started.close();
    let mut pull = Box::pin(b.pull(PullMode::Scheduled));
    assert!(pull.as_mut().now_or_never().is_none());
    disk.writer
        .files
        .borrow_mut()
        .insert(NOTE.into(), bytes.to_vec());
    disk.gates.copy_started.open();
    pull.await
}

async fn assert_preserved(b: &Device, id: &str, original: &[u8], copies: &[&[u8]]) {
    let state = b.disk().state(id);
    assert_eq!(state["dirty"]["baseRevision"], 2);
    assert_eq!(state["dirty"]["hash"], disk::hash(original));
    assert!(b.disk().journals.borrow().is_empty());
    assert_eq!(b.vault.cursor.get(), 2);
    b.pull(PullMode::Scheduled).await.unwrap();
    assert_eq!(b.disk().state(id), state);
    let files = b.disk().writer.files.borrow();
    assert_eq!(files[NOTE], original);
    assert_eq!(files.len(), copies.len() + 1);
    for bytes in copies {
        assert!(files.iter().any(
            |(path, body)| crate::rules::conflict_original(path).as_deref() == Some(NOTE)
                && body == bytes
        ));
    }
}

#[test]
fn merge_preserves_bytes_that_decode_to_the_same_text_under_both_policies() {
    for prefer_remote in [false, true] {
        async {
            let local = "Title\n\nlocal \u{fffd} line\n";
            let (_, b, id) = divergent(BASE, local, REMOTE).await;
            b.vault.policy.prefer_remote.set(prefer_remote);
            b.disk().cannot_compare.set(true);
            let malformed = b"Title\n\nlocal \xff line\n";
            assert_eq!(String::from_utf8_lossy(malformed), local);
            change_source_during_copy(&b, malformed).await.unwrap();
            assert_preserved(
                &b,
                &id,
                malformed,
                &["Remote title\n\nlocal \u{fffd} line\n".as_bytes()],
            )
            .await;
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn replay_preserves_an_incomplete_utf8_character_on_a_text_only_host() {
    async {
        let (_, mut b, id) = divergent(BASE, LOCAL, "원격 제목\n\noriginal line\n").await;
        let merged = "원격 제목\n\nlocal line\n".as_bytes();
        b.disk().fail.truncate_write.set(Some(1));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        b.restart();
        b.disk().cannot_compare.set(true);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_preserved(&b, &id, &merged[..1], &[merged]).await;
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn editing_during_torn_merge_recovery_queues_the_bytes_on_disk() {
    crate::test_support::run_ready(async {
        let (a, mut b, id) = divergent(BASE, LOCAL, "원격 제목\n\noriginal line\n").await;
        b.disk().fail.truncate_write.set(Some(1));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        b.restart();
        b.disk().cannot_compare.set(true);
        b.disk().gates.copy_started.close();
        let mut replay = Box::pin(b.recover());
        assert!(replay.as_mut().now_or_never().is_none());
        let edit = "saved during recovery";
        b.disk().put(NOTE, edit);
        b.disk().gates.copy_started.open();
        replay.await.unwrap();

        assert_eq!(b.disk().text(NOTE).as_deref(), Some(edit));
        assert_eq!(
            b.disk().state(&id)["dirty"]["hash"],
            disk::hash(edit.as_bytes())
        );
        assert_eq!(b.copies(), ["원격 제목\n\nlocal line\n"]);
        assert!(b.disk().journals.borrow().is_empty());
        b.crash_and_reopen();
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(edit));
        assert_eq!(b.copies(), ["원격 제목\n\nlocal line\n"]);
    });
}

#[test]
fn replay_keeps_a_competing_copy_and_changed_source_after_reconcile_fails() {
    async {
        let (_, mut b, id) = divergent(BASE, LOCAL, REMOTE).await;
        b.vault.policy.prefer_remote.set(true);
        b.disk().cannot_compare.set(true);
        b.disk()
            .edits
            .competing_copy
            .replace(Some(b"other note".to_vec()));
        b.disk().atomic_create.set(true);
        b.disk().fail.reconcile.set(true);
        assert_eq!(
            change_source_during_copy(&b, &[255]).await.unwrap_err(),
            "interrupted reconcile"
        );
        assert!(b.disk().journals.borrow().contains_key(&id));
        b.restart();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_preserved(&b, &id, &[255], &[b"other note", MERGED.as_bytes()]).await;
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn rename_preserves_identity_on_either_side_of_merge_recovery() {
    use crate::local::events::Change;
    for recover_first in [false, true] {
        async {
            let (a, mut b, id) = divergent(BASE, LOCAL, REMOTE).await;
            b.disk().fail.rebase.set(true);
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "rebase failed"
            );
            assert_eq!(b.disk().text(NOTE).as_deref(), Some(MERGED));
            assert_eq!(b.disk().journals.borrow().len(), 1);
            b.restart();
            b.disk().writer.files.borrow_mut().remove(NOTE);
            b.disk().put("renamed.md", MERGED);
            if recover_first {
                b.queue_event("untracked.md", Change::Delete).await.unwrap();
                assert!(b.disk().journals.borrow().is_empty());
            }
            b.disk().tables.pending_writes.replace(Some(Vec::new()));
            assert_eq!(
                b.queue_event(
                    "renamed.md",
                    Change::Rename {
                        old_path: NOTE.into(),
                        from_included: true,
                        has_file: true
                    }
                )
                .await
                .unwrap(),
                "queued"
            );
            let writes = b.disk().tables.pending_writes.take().unwrap();
            assert!(!writes.is_empty());
            assert!(writes.iter().all(|op| *op == crate::Operation::Upsert));
            assert!(b.disk().journals.borrow().is_empty());
            assert_eq!(b.entry_id("renamed.md").await, id);
            assert_eq!(b.vault.mutations().await.unwrap().len(), 1);
            let dirty = &b.disk().state(&id)["dirty"];
            assert_eq!(dirty["baseRevision"], 2);
            assert_eq!(dirty["hash"], disk::hash(MERGED.as_bytes()));
            b.push().await.unwrap();
            a.pull(PullMode::Scheduled).await.unwrap();
            assert!(a.disk().text(NOTE).is_none());
            assert_eq!(a.entry_id("renamed.md").await, id);
            assert_eq!(a.disk().text("renamed.md").as_deref(), Some(MERGED));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn replay_after_saving_a_copy_discards_its_stage_and_publishes_once() {
    for edit_again in [false, true] {
        crate::test_support::run_ready(async {
            let remote = "원격 제목\n\noriginal line\n";
            let merged = "원격 제목\n\nlocal line\n";
            let (a, mut b, id) = divergent(BASE, LOCAL, remote).await;
            // Lose power during the first UTF-8 character, then again after
            // the recovery copy reaches disk but before its stage is removed.
            b.disk().fail.truncate_write.set(Some(2));
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "interrupted write"
            );
            b.restart();
            b.disk().fail.interrupt_copy.set(true);
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "interrupted after saving copy"
            );
            assert!(b.disk().staged_copy.borrow().is_some());
            assert!(b.disk().journals.borrow().contains_key(&id));
            assert_eq!(b.cursor(), 1);
            b.restart();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert!(b.disk().staged_copy.borrow().is_none());
            assert_preserved(&b, &id, merged.as_bytes(), &[&merged.as_bytes()[..2]]).await;

            let expected = if edit_again {
                b.touch();
                b.disk().put(NOTE, "edited after recovery");
                "edited after recovery"
            } else {
                merged
            };
            b.restart();
            let uploads = a.remote.uploads.get();
            assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
            assert_eq!(b.push().await.unwrap().mutations_pushed, 0);
            assert_eq!(a.remote.uploads.get(), uploads + 1);
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(a.entry_id(NOTE).await, id);
            assert_eq!(a.disk().text(NOTE).as_deref(), Some(expected));
            assert_eq!(a.disk().state(&id)["remote"]["revision"], 3);
            let files = b.disk().writer.files.borrow();
            assert_eq!(files.len(), 2);
            assert!(files.values().any(|bytes| bytes == &merged.as_bytes()[..2]));
        });
    }
}

#[test]
fn cold_replay_at_each_merge_write_preserves_both_edits_and_commits_once() {
    use Point::*;
    for (point, nth) in [
        (JournalSaved, 1),
        (FileWritten, 1),
        (EntryStored, 1),
        (EntryStored, 2),
        (EntryStored, 3),
        (JournalRemoved, 1),
    ] {
        crate::test_support::run_ready(async {
            let (a, mut b, _) = divergent(BASE, LOCAL, REMOTE).await;
            b.crash_at(point, nth, async |d| d.pull(PullMode::Scheduled).await);
            assert_eq!(b.cursor(), 1);
            b.recover().await.unwrap();
            b.crash_and_reopen();
            convergence::converge([&b, &a], &[(NOTE.into(), MERGED.into())].into()).await;
            assert_eq!(a.remote.cursor.get(), 3, "{point:?} #{nth}");
            assert!(a.copies().is_empty() && b.copies().is_empty());
        });
    }
}

#[test]
fn restarting_after_a_binary_conflict_copy_preserves_each_version_once() {
    crate::test_support::run_ready(async {
        let path = "image.bin";
        for edit_copy in [false, true] {
            let (a, mut b) = pair();
            a.publish(path, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            b.edit(path, "local").await;
            a.publish(path, "remote").await;
            let id = b.entry_id(path).await;

            // The first row change clears the pending edit, after its copy
            // exists on disk. Reopen with the original mutation still queued.
            b.crash_at(Point::BeforeEntryCommit, 1, async |d| {
                d.pull(PullMode::Scheduled).await
            });
            assert_eq!(b.copies(), ["local"]);
            assert!(!b.disk().state(&id)["dirty"].is_null());
            assert_eq!(b.cursor(), 1);
            if edit_copy {
                let copy = b
                    .disk()
                    .writer
                    .files
                    .borrow()
                    .keys()
                    .find(|p| crate::rules::conflict_original(p).as_deref() == Some(path))
                    .unwrap()
                    .clone();
                b.disk().put(&copy, "edited copy");
            }
            b.vault.policy.wall_clock.set(Some(crate::rules::LocalTime {
                day: 3,
                ..TEST_TIME
            }));
            b.pull(PullMode::Scheduled).await.unwrap();
            b.crash_and_reopen();
            b.pull(PullMode::Scheduled).await.unwrap();
            let preserved = b.copies();
            if edit_copy {
                assert_eq!(preserved, ["edited copy", "local"]);
            } else {
                assert_eq!(preserved, ["local"]);
            }
            assert_eq!(b.disk().text(path).as_deref(), Some("remote"));
            assert!(b.disk().state(&id)["dirty"].is_null());
            assert!(b.disk().journals.borrow().is_empty());
            assert_eq!(b.cursor(), 2);
        }
    });
}

#[test]
fn pending_binary_edit_is_copied_unless_remote_is_preferred() {
    crate::test_support::run_ready(async {
        let path = "Folder/image.bin";
        let local = [0, 255, 9, 3];
        let remote = [0, 8, 254, 3];
        for prefer_remote in [false, true] {
            let (a, b) = pair();
            a.publish(path, "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            b.vault.policy.prefer_remote.set(prefer_remote);
            for (device, bytes) in [(&b, local), (&a, remote)] {
                device.touch();
                device
                    .disk()
                    .writer
                    .files
                    .borrow_mut()
                    .insert(path.into(), bytes.to_vec());
                device.scan().await.unwrap();
            }
            a.push().await.unwrap();
            b.pull(PullMode::Scheduled).await.unwrap();
            let files = b.disk().writer.files.borrow();
            assert_eq!(files[path], remote);
            assert_eq!(files.len(), if prefer_remote { 1 } else { 2 });
            if !prefer_remote {
                assert!(files.iter().any(|(copy, bytes)| {
                    crate::rules::conflict_original(copy).as_deref() == Some(path)
                        && bytes == &local
                }));
            }
        }
    })
}
