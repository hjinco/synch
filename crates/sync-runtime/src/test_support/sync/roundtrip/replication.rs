use super::*;

#[test]
fn encrypted_push_reaches_an_independent_vault_and_checkpoints_once() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "private body").await;
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.vault.cursor.get(), 1);
        let (row, _) = a.remote.receipts.borrow().values().next().unwrap().clone();
        assert_eq!(row.as_object().unwrap().len(), 6);
        assert!(!row.to_string().contains(PATH));
        assert!(
            !a.remote.blobs.borrow()[row["blobId"].as_str().unwrap()]
                .windows(12)
                .any(|w| w == b"private body")
        );
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("private body"));
        assert_eq!(b.vault.cursor.get(), 1);
        let id = row["entryId"].as_str().unwrap();
        for d in [&a, &b] {
            let state = d.disk().state(id);
            assert_eq!(state["remote"]["revision"], 1);
            assert!(state["dirty"].is_null());
        }
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.trace.downloads.borrow().len(), 1);
    }
    .now_or_never()
    .unwrap()
}
#[test]
fn stale_push_recovers_both_edits_without_skipping_the_regular_pull() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        a.edit(PATH, "first edit").await;
        b.edit(PATH, "second edit").await;
        a.push().await.unwrap();
        let result = b.push().await.unwrap();
        assert_eq!(result.stale_mutations.len(), 1);
        b.pull(PullMode::Recover(
            result
                .stale_mutations
                .into_iter()
                .map(|s| s.entry_id)
                .collect(),
        ))
        .await
        .unwrap();
        assert_eq!(b.vault.cursor.get(), 1);
        assert_eq!(b.disk().text(PATH).as_deref(), Some("first edit"));
        let copy = b.disk().trace.conflicts.borrow()[0]
            .conflict_path
            .clone()
            .unwrap();
        assert_eq!(b.disk().text(&copy).as_deref(), Some("second edit"));
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.cursor.get(), 2);
        assert_eq!(b.disk().trace.conflicts.borrow().len(), 1);
        b.scan().await.unwrap();
        assert!(b.vault.mutations().await.unwrap().is_empty());
        // Conflict copies stay local until the user gives them a regular name.
        b.rename(&copy, "recovered.bin").await;
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(PATH).as_deref(), Some("first edit"));
        assert_eq!(a.disk().text(&copy), None);
        assert_eq!(
            a.disk().text("recovered.bin").as_deref(),
            Some("second edit")
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn acknowledgement_rebinds_an_edit_made_while_the_commit_is_in_flight() {
    async {
        let (a, b) = pair();
        const NOTE: &str = "note.md";
        a.edit(NOTE, "base").await;
        a.push().await.unwrap();
        a.edit(NOTE, "earlier text edit").await;
        a.remote.reply.close();
        let mut pushing = Box::pin(a.push());
        assert!(pushing.as_mut().now_or_never().is_none());
        assert_eq!(a.remote.cursor.get(), 2);
        let newer = "newest local edit";
        a.edit(NOTE, newer).await;
        // Yield after this receipt so the next mutation can be inspected before sending.
        a.interrupted.set(true);
        a.remote.reply.open();
        pushing.await.unwrap();
        let id = a.remote.entries.borrow().keys().next().unwrap().clone();
        let state = a.disk().state(&id);
        let base = state["remote"]["blobId"].as_str().unwrap();
        assert_eq!(
            a.disk().cached.borrow()[base].1,
            a.remote.blobs.borrow()[base]
        );
        let dirty = &state["dirty"];
        assert_eq!(dirty["baseRevision"], 2);
        assert_eq!(dirty["hash"], disk::hash(newer.as_bytes()));
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(newer));
        let pending: Pending = serde_json::from_value(dirty.clone()).unwrap();
        let metadata = a.vault.pending_metadata(&pending).await.unwrap();
        assert_eq!(metadata.path, NOTE);
        assert_eq!(metadata.hash, Some(disk::hash(newer.as_bytes())));
        a.interrupted.set(false);
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(newer));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_write_keeps_the_cursor_for_the_next_pull() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "retry the download").await;
        a.push().await.unwrap();
        b.disk().fail.write.set(Some(PATH));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.vault.cursor.get(), 0);
        assert_eq!(b.disk().text(PATH), None);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("retry the download"));
        assert_eq!(b.vault.cursor.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn identical_unpushed_text_adopts_remote_identity_and_caches_an_encrypted_base() {
    async {
        let (a, b) = pair();
        let path = "Folder/shared.md";
        let body = "same body";
        a.edit(path, body).await;
        b.edit(path, body).await;
        let stat = b.disk().stat_for(path).unwrap();
        let draft = b.vault.mutations().await.unwrap().pop().unwrap().entry_id;
        a.push().await.unwrap();
        let entry = a.remote.entries.borrow().values().next().unwrap().clone();
        let blob = entry.blob_id.as_deref().unwrap();
        // Adoption must work even when the server cannot serve the blob.
        a.remote.blobs.borrow_mut().remove(blob);
        b.pull(PullMode::Scheduled).await.unwrap();

        assert_eq!(b.vault.cursor.get(), 1);
        assert!(b.vault.trace.downloads.borrow().is_empty());
        assert!(b.disk().trace.conflicts.borrow().is_empty());
        assert_eq!(b.disk().writer.files.borrow().len(), 1);
        assert_eq!(b.disk().text(path).as_deref(), Some(body));
        assert!(b.disk().state(&draft).is_null());
        assert!(b.vault.mutations().await.unwrap().is_empty());
        let row: store::EntryRow =
            store::query(b.disk().tables(), read::entry(entry.entry_id.clone()))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(row.entry_id, entry.entry_id);
        assert_eq!(row.path.as_deref(), Some(path));
        assert_eq!(row.revision, 1);
        assert_eq!(row.blob_id.as_deref(), Some(blob));
        assert_eq!(row.hash, Some(disk::hash(body.as_bytes())));
        assert_eq!(row.local_mtime, Some(stat.mtime));
        assert_eq!(row.local_size, Some(stat.size));
        let host = &b.vault.encrypted.as_ref().unwrap().host;
        let (hash, bytes) = host.cached.borrow()[blob].clone();
        assert_eq!(hash, disk::hash(body.as_bytes()));
        assert_eq!(
            host.context
                .cipher
                .decrypt_blob(&bytes, blob)
                .await
                .unwrap(),
            body.as_bytes()
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn same_path_keeps_both_remote_files_even_after_an_interrupted_write() {
    for interrupt in [false, true] {
        async {
            let (a, b) = pair();
            let c = Device::new("c", &a.remote);
            let path = "Folder/shared.md";
            let copy = "Folder/shared.sync-conflict-20260102-030405.md";
            a.edit(path, "first").await;
            b.edit(path, "second").await;
            a.push().await.unwrap();
            b.push().await.unwrap();
            let first = a.vault.owner(path).await.unwrap().unwrap().entry_id;
            let second = b.vault.owner(path).await.unwrap().unwrap().entry_id;
            if interrupt {
                c.disk().fail.write.set(Some(copy));
                assert_eq!(
                    c.pull(PullMode::Scheduled).await.unwrap_err(),
                    "write failed"
                );
                assert_eq!(c.disk().text(path).as_deref(), Some("first"));
                assert_eq!(c.disk().text(copy), None);
                assert_eq!(c.vault.cursor.get(), 0);
                assert_eq!(c.disk().journals.borrow().len(), 2);
                assert!(c.disk().gate.is_empty());
            }

            c.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(c.vault.cursor.get(), 2);
            assert!(c.disk().journals.borrow().is_empty());
            assert_eq!(c.disk().writer.files.borrow().len(), 2);
            assert_eq!(c.disk().text(path).as_deref(), Some("first"));
            assert_eq!(c.disk().text(copy).as_deref(), Some("second"));
            assert_eq!(
                c.vault
                    .entry(&first)
                    .await
                    .unwrap()
                    .unwrap()
                    .path
                    .as_deref(),
                Some(path)
            );
            assert_eq!(
                c.vault
                    .entry(&second)
                    .await
                    .unwrap()
                    .unwrap()
                    .path
                    .as_deref(),
                Some(copy)
            );
            let conflicts = c.disk().trace.conflicts.borrow();
            assert_eq!(conflicts.len(), 1);
            assert_eq!(conflicts[0].entry_id, second);
            assert_eq!(conflicts[0].reason, "remote_path_collision");
            assert_eq!(conflicts[0].original_path, path);
            assert_eq!(conflicts[0].conflict_path.as_deref(), Some(copy));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn replay_preserves_an_edit_made_after_an_interrupted_download() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        a.edit(PATH, "remote").await;
        a.push().await.unwrap();
        b.disk().fail.write.set(Some(PATH));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.vault.cursor.get(), 1);
        assert_eq!(b.disk().journals.borrow().len(), 1);
        b.disk().put(PATH, "independent edit");
        b.recover().await.unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        assert_eq!(b.disk().text(PATH).as_deref(), Some("independent edit"));
        assert_eq!(b.vault.cursor.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn paged_pull_restarts_at_the_last_committed_window_after_a_write_failure() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.remote.page_limit.set(Some(1));
        let paths = ["first.md", "second.md", "third.md"];
        for path in paths {
            a.edit(path, path).await;
            a.push().await.unwrap();
        }
        b.disk().fail.write.set(Some(paths[1]));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.disk().text(paths[0]).as_deref(), Some(paths[0]));
        assert!(b.disk().text(paths[2]).is_none());
        let first = b.entry_id(paths[0]).await;
        let restart = b.vault.trace.requests.borrow().len();
        b.restart();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.trace.requests.borrow()[restart]["sinceCursor"], 1);
        assert_eq!(b.cursor(), 3);
        assert_eq!(
            b.vault
                .trace
                .downloads
                .borrow()
                .iter()
                .filter(|id| **id == first)
                .count(),
            1
        );
        for path in paths {
            assert_eq!(b.entry_id(path).await, a.entry_id(path).await);
            assert_eq!(b.disk().text(path).as_deref(), Some(path));
        }
        assert!(b.disk().journals.borrow().is_empty());
    });
}

#[test]
fn interrupted_journal_replay_keeps_the_partial_file_and_resumes_once() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.publish(PATH, "remote body").await;
        b.disk().fail.truncate_write.set(Some(3));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        assert_eq!(b.disk().text(PATH).as_deref(), Some("rem"));
        b.crash_and_reopen();
        b.disk().fail.write.set(Some(PATH));
        assert_eq!(b.recover().await.unwrap_err(), "write failed");
        assert_eq!(b.cursor(), 0);
        assert_eq!(b.disk().journals.borrow().len(), 1);
        b.crash_and_reopen();
        b.recover().await.unwrap();
        b.recover().await.unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        assert_eq!(b.cursor(), 0);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.cursor(), 1);
        assert_eq!(b.disk().text(PATH).as_deref(), Some("remote body"));
        assert_eq!(b.copies(), ["rem"]);
    });
}

#[test]
fn replayed_deletion_preserves_a_directory_at_the_old_file_path() {
    crate::test_support::run_ready(async {
        let (a, mut b) = pair();
        a.edit("folder", "former file").await;
        a.push().await.unwrap();
        let id = a.entry_id("folder").await;
        a.disk().writer.files.borrow_mut().remove("folder");
        a.notify("folder", crate::local::events::Change::Delete)
            .await;
        a.push().await.unwrap();
        b.disk().put("folder/note.md", "local note");
        for known in [false, true] {
            if known {
                // Replay the same tombstone after a lost checkpoint.
                b.vault.cursor.set(1);
                b.restart();
            }
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.cursor(), 2);
            assert_eq!(b.disk().state(&id)["remote"]["revision"], 2);
            assert_eq!(b.disk().state(&id)["remote"]["deleted"], true);
            assert_eq!(
                b.disk().text("folder/note.md").as_deref(),
                Some("local note")
            );
            assert!(b.disk().trace.removals.borrow().is_empty());
            assert!(b.disk().trace.conflicts.borrow().is_empty());
            assert!(b.disk().journals.borrow().is_empty());
        }
    });
}

#[test]
fn authenticated_replay_preserves_the_pending_edit() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.publish(PATH, "old").await;
        let id = a.entry_id(PATH).await;
        let old = a.remote.entries.borrow()[&id].clone();
        a.publish(PATH, "current").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        b.edit(PATH, "local").await;
        let before = b.disk().state(&id);
        let downloads = b.vault.trace.downloads.borrow().len();
        // Replay genuine metadata and ciphertext under their original revision.
        let current = a
            .remote
            .entries
            .borrow_mut()
            .insert(id.clone(), old)
            .unwrap();
        b.pull(PullMode::Recover(vec![id.clone()])).await.unwrap();
        assert_eq!(*b.vault.trace.rollbacks.borrow(), [json!([id, PATH, 2, 1])]);
        assert_eq!(b.cursor(), 2);
        assert_eq!(b.disk().state(&id), before);
        assert_eq!(b.disk().text(PATH).as_deref(), Some("local"));
        assert_eq!(b.vault.trace.downloads.borrow().len(), downloads);
        a.remote.entries.borrow_mut().insert(id, current);
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(PATH).as_deref(), Some("local"));
    });
}

#[test]
fn invalidation_during_journal_read_leaves_the_partial_download_for_the_next_run() {
    for (reattach, scheduled) in [(false, false), (true, false), (false, true), (true, true)] {
        crate::test_support::run_ready(async {
            let (a, mut b) = pair();
            a.publish(PATH, "remote body").await;
            b.disk().fail.truncate_write.set(Some(3));
            assert_eq!(
                b.pull(PullMode::Scheduled).await.unwrap_err(),
                "interrupted write"
            );
            let id = a.entry_id(PATH).await;
            b.disk().gates.journal_read.close();
            let device = &b;
            let mut replay = Box::pin(async {
                if scheduled {
                    device.pull(PullMode::Scheduled).await
                } else {
                    device.recover().await
                }
            });
            assert!(replay.as_mut().now_or_never().is_none());
            let error = invalidate(&b, reattach);
            b.disk().gates.journal_read.open();
            assert_eq!(replay.await.unwrap_err(), error);
            assert_eq!(b.cursor(), 0);
            assert_eq!(b.disk().text(PATH).as_deref(), Some("rem"));
            assert!(b.copies().is_empty());
            assert!(b.disk().journals.borrow().contains_key(&id));

            b.restart();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.cursor(), 1);
            assert_eq!(b.disk().text(PATH).as_deref(), Some("remote body"));
            assert_eq!(b.copies(), ["rem"]);
            assert!(b.disk().journals.borrow().is_empty());
            assert_eq!(b.push().await.unwrap().mutations_pushed, 0);
        });
    }
}

#[test]
fn invalidated_pull_resumes_from_the_last_durable_write() {
    #[derive(Clone, Copy, Debug, PartialEq)]
    enum Stage {
        Targeted,
        Download,
        Apply,
        Journal,
        Installed,
        Cleaned,
    }
    use Stage::*;
    for reattach in [false, true] {
        for stage in [Targeted, Download, Apply, Journal, Installed, Cleaned] {
            crate::test_support::run_ready(async {
                let (a, mut b) = pair();
                a.publish(PATH, "remote body").await;
                let id = a.entry_id(PATH).await;
                let gate = match stage {
                    Targeted => &b.vault.gates.targeted,
                    Download => &b.vault.gates.download,
                    Apply => &b.vault.gates.write,
                    Journal => &b.disk().gates.journal_saved,
                    Installed => &b.disk().gates.installed,
                    Cleaned => &b.disk().gates.cleaned,
                };
                let mode = if stage == Targeted {
                    PullMode::Recover(vec![id.clone()])
                } else {
                    PullMode::Scheduled
                };
                gate.close();
                let mut pull = Box::pin(b.pull(mode));
                assert!(pull.as_mut().now_or_never().is_none(), "{stage:?}");
                let error = invalidate(&b, reattach);
                gate.open();
                assert_eq!(pull.await.unwrap_err(), error, "{stage:?}");
                assert_eq!(b.cursor(), 0, "{stage:?}");
                assert_eq!(
                    b.disk().text(PATH).as_deref(),
                    matches!(stage, Installed | Cleaned).then_some("remote body"),
                    "{stage:?}"
                );
                assert_eq!(
                    b.disk().journals.borrow().contains_key(&id),
                    matches!(stage, Journal | Installed),
                    "{stage:?}"
                );
                if stage == Targeted {
                    assert!(b.vault.trace.downloads.borrow().is_empty());
                }
                b.restart();
                b.pull(PullMode::Scheduled).await.unwrap();
                assert_eq!(b.cursor(), 1);
                assert_eq!(b.disk().text(PATH).as_deref(), Some("remote body"));
                assert!(b.disk().journals.borrow().is_empty());
                assert!(b.copies().is_empty());
                assert_eq!(b.push().await.unwrap().mutations_pushed, 0);
            });
        }
    }
}

#[test]
fn competing_remote_claims_adopt_a_local_draft_only_once() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        let c = Device::new("c", &a.remote);
        let path = "shared.md";
        c.edit(path, "unpublished").await;
        a.publish(path, "first").await;
        b.publish(path, "second").await;
        let first = a.entry_id(path).await;
        c.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(c.entry_id(path).await, first);
        assert_eq!(c.disk().text(path).as_deref(), Some("first"));
        assert_eq!(c.copies(), ["second", "unpublished"]);
        assert!(c.vault.mutations().await.unwrap().is_empty());
        c.scan().await.unwrap();
        c.sync().await.unwrap();
        assert_eq!(c.copies(), ["second", "unpublished"]);
        assert_eq!(c.cursor(), 2);
    });
}

#[test]
fn remote_creation_at_a_renamed_path_does_not_cancel_unrelated_pending_delete() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.publish("old.md", "original").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let original = b.entry_id("old.md").await;
        b.rename("old.md", "new.md").await;
        b.remove("new.md").await;
        let pending = b.vault.mutations().await.unwrap();
        assert_eq!(pending.len(), 1);
        let delete = &pending[0];
        assert_eq!(delete.entry_id, original);
        assert_eq!(delete.op, sync_content::Operation::Delete);
        assert_eq!(
            b.vault.pending_metadata(delete).await.unwrap().path,
            "new.md"
        );

        a.publish("new.md", "replacement").await;
        let replacement = a.entry_id("new.md").await;
        assert_ne!(original, replacement);
        b.pull(PullMode::Scheduled).await.unwrap();
        let remaining = b.vault.mutations().await.unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].mutation_id, delete.mutation_id);
        assert!(b.disk().trace.conflicts.borrow().is_empty());

        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        a.pull(PullMode::Scheduled).await.unwrap();
        for device in [&a, &b] {
            assert_eq!(device.disk().state(&original)["remote"]["deleted"], true);
            assert_eq!(device.disk().text("old.md"), None);
            assert_eq!(device.entry_id("new.md").await, replacement);
            assert_eq!(device.disk().text("new.md").as_deref(), Some("replacement"));
            assert!(device.vault.mutations().await.unwrap().is_empty());
        }
    });
}
