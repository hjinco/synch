use super::*;

#[test]
fn renamed_note_reuses_its_committed_blob_until_the_server_rejects_it() {
    for missing in [None, Some("blob_not_found"), Some("blob_not_staged")] {
        async {
            let (mut a, b) = pair();
            a.edit("note.md", "body").await;
            a.push().await.unwrap();
            let id = a.entry_id("note.md").await;
            let original = a.disk().state(&id)["remote"]["blobId"].clone();
            a.rename("note.md", "moved.md").await;
            // Reopen the same store with empty session caches.
            a.restart();
            a.remote.missing_blob.set(missing);
            a.push().await.unwrap();
            let state = a.disk().state(&id);
            assert_eq!(state["remote"]["revision"], 2);
            assert_eq!(state["remote"]["blobId"] == original, missing.is_none());
            assert_eq!(state["local"]["blobId"], state["remote"]["blobId"]);
            assert_eq!(a.remote.uploads.get(), 1 + usize::from(missing.is_some()));
            let blob = state["remote"]["blobId"].as_str().unwrap();
            assert_eq!(a.disk().cached.borrow()[blob].0, disk::hash(b"body"));
            assert!(a.vault.mutations().await.unwrap().is_empty());
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("moved.md").as_deref(), Some("body"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn missing_blob_reply_does_not_replace_an_edit_made_in_flight() {
    async {
        let (a, b) = pair();
        a.edit("note.md", "body").await;
        a.push().await.unwrap();
        let id = a.entry_id("note.md").await;
        a.rename("note.md", "moved.md").await;
        a.remote.missing_blob.set(Some("blob_not_found"));
        a.commit_reply().close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        a.edit("moved.md", "newer").await;
        let edited = a.disk().state(&id)["dirty"]["blobId"].clone();
        a.commit_reply().open();
        push.await.unwrap();
        assert_eq!(a.remote.uploads.get(), 2);
        assert_eq!(a.disk().state(&id)["remote"]["blobId"], edited);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("moved.md").as_deref(), Some("newer"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn server_behind_preserves_the_edit_without_rewinding_the_cursor() {
    for race in [false, true] {
        async {
            let (a, _) = pair();
            a.edit("note.md", "base").await;
            a.push().await.unwrap();
            let id = a.entry_id("note.md").await;
            a.edit("note.md", "local body").await;
            a.vault.cursor.set(17);
            a.remote.entries.borrow_mut().remove(&id);
            a.remote
                .expected_bases
                .borrow_mut()
                .insert(id.clone(), [1].into());
            let first = "note.sync-conflict-20260102-030405.md";
            let next = "note.sync-conflict-20260102-030405-2.md";
            let last = "note.sync-conflict-20260102-030405-3.md";
            if race {
                a.disk().put(first, "taken");
                a.disk().writer.conditional.set(true);
                a.disk().writer.race.set(true);
            }
            a.push().await.unwrap();
            if race {
                assert_eq!(a.disk().text(first).as_deref(), Some("taken"));
                assert_eq!(a.disk().text(next).as_deref(), Some("editor"));
            }
            let copy = if race { last } else { first };
            assert_eq!(a.disk().text(copy).as_deref(), Some("local body"));
            assert_eq!(
                *a.disk().trace.push_copies.borrow(),
                [(id.clone(), Some(copy.into()))]
            );
            assert_eq!(a.cursor(), 17);
            assert_eq!(a.disk().state(&id)["remote"]["revision"], 1);
            assert!(a.vault.mutations().await.unwrap().is_empty());
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn partial_batch_survives_restart_and_retries_only_the_rejected_edit() {
    for reversed in [false, true] {
        crate::test_support::run_ready(async {
            let (mut a, b) = pair();
            for path in ["note.md", "task.md"] {
                a.edit(path, "base").await;
            }
            a.push().await.unwrap();
            let note = a.entry_id("note.md").await;
            let task = a.entry_id("task.md").await;
            a.edit("note.md", "local note").await;
            a.edit("task.md", "local task").await;
            let pending = a.disk().state(&task)["dirty"].clone();
            let accepted = a.disk().state(&note)["dirty"].clone();
            a.remote.unavailable.replace(Some(task.clone()));
            a.remote.reverse_replies.set(reversed);
            assert_eq!(a.push().await.err().unwrap(), "rejected");
            assert_eq!(a.remote.last_batch_size.get(), 2);
            a.restart();
            let state = a.disk().state(&note);
            assert_eq!(state["remote"]["revision"], 2);
            assert_eq!(state["remote"]["blobId"], accepted["blobId"]);
            assert_eq!(state["remote"]["hash"], disk::hash(b"local note"));
            assert!(state["dirty"].is_null());
            assert_eq!(a.disk().state(&task)["dirty"], pending);
            a.remote.unavailable.take();
            assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
            assert_eq!(a.remote.last_batch_size.get(), 1);
            assert_eq!(a.remote.cursor.get(), 4);
            assert!(a.vault.mutations().await.unwrap().is_empty());
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("note.md").as_deref(), Some("local note"));
            assert_eq!(b.disk().text("task.md").as_deref(), Some("local task"));
        });
    }
}

#[test]
fn retry_rechecks_an_unreported_save_before_committing_cached_ciphertext() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        let path = "note.md";
        a.edit(path, "first").await;
        let id = a.entry_id(path).await;
        a.live.fail_commit.set(true);
        assert_eq!(a.push().await.err().unwrap(), "commit failed");
        let old = a.disk().state(&id)["dirty"].clone();
        assert_eq!(a.remote.uploads.get(), 1);
        // Same size and timestamp, with no watcher event before the retry.
        a.disk().put(path, "newer");
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.remote.uploads.get(), 2);
        assert_eq!(a.remote.receipts.borrow().len(), 1);
        assert!(
            !a.remote
                .receipts
                .borrow()
                .contains_key(old["mutationId"].as_str().unwrap())
        );
        assert_ne!(a.disk().state(&id)["remote"]["blobId"], old["blobId"]);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(path).as_deref(), Some("newer"));
    });
}
