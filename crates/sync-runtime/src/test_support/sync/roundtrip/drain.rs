use super::*;
use crate::local::events::Change;

#[test]
fn reordered_batch_replies_preserve_a_new_edit_and_reuse_the_renamed_blob() {
    async {
        let (a, b) = pair();
        a.edit("edit.md", "base").await;
        a.edit("rename.md", "original").await;
        a.push().await.unwrap();
        let edit = a.entry_id("edit.md").await;
        let rename = a.entry_id("rename.md").await;
        a.edit("edit.md", "sent").await;
        a.edit("rename.md", "moved body").await;
        a.remote.reverse_replies.set(true);
        a.commit_reply().close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(a.remote.last_batch_size.get(), 2);
        let first = a.remote.entries.borrow().clone();
        // Deliver watcher events while both acknowledgements are still in flight.
        a.touch();
        a.disk().put("edit.md", "newer");
        a.notify("edit.md", Change::Modify).await;
        a.disk().writer.files.borrow_mut().remove("rename.md");
        a.disk().put("moved.md", "moved body");
        a.notify(
            "moved.md",
            Change::Rename {
                old_path: "rename.md".into(),
                from_included: true,
                has_file: true,
            },
        )
        .await;
        a.commit_reply().open();
        push.await.unwrap();
        assert_eq!(a.remote.uploads.get(), 5);
        assert_eq!(a.cursor(), 6);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        assert!(a.disk().trace.push_copies.borrow().is_empty());
        for (id, path, body, reused) in [
            (&edit, "edit.md", "newer", false),
            (&rename, "moved.md", "moved body", true),
        ] {
            let state = a.disk().state(id);
            assert_eq!(first[id].revision, 2);
            assert_eq!(state["remote"]["revision"], 3);
            assert_eq!(
                state["remote"]["blobId"] == json!(first[id].blob_id),
                reused
            );
            for side in ["local", "remote"] {
                assert_eq!(state[side]["path"], path);
                assert_eq!(state[side]["hash"], disk::hash(body.as_bytes()));
            }
        }
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("edit.md").as_deref(), Some("newer"));
        assert_eq!(b.disk().text("moved.md").as_deref(), Some("moved body"));
        assert_eq!(b.disk().text("rename.md"), None);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn unobserved_edit_replaces_the_stale_mutation_in_the_same_drain() {
    async {
        let (a, b) = pair();
        a.edit("note.md", "stale body").await;
        let id = a.entry_id("note.md").await;
        let old = &a.disk().state(&id)["dirty"];
        a.disk().put("note.md", "current body");
        a.push().await.unwrap();
        assert_eq!(a.cursor(), 1);
        assert_eq!(a.remote.uploads.get(), 1);
        assert!(
            !a.remote
                .receipts
                .borrow()
                .contains_key(old["mutationId"].as_str().unwrap())
        );
        assert!(a.vault.mutations().await.unwrap().is_empty());
        let state = a.disk().state(&id);
        assert_ne!(state["remote"]["blobId"], old["blobId"]);
        assert_eq!(state["local"]["hash"], disk::hash(b"current body"));
        assert_eq!(state["local"]["localSize"].as_f64(), Some(12.));
        assert!(state["local"]["localMtime"].is_null());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("note.md").as_deref(), Some("current body"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn matching_stat_blocks_before_read_and_the_exact_encrypted_limit_allows_retry() {
    async {
        let (a, b) = pair();
        a.edit("note.md", "payload").await;
        let id = a.entry_id("note.md").await;
        let original = a.disk().state(&id)["dirty"]["mutationId"].clone();
        let size = crate::crypto::encrypted_blob_size(7) as u64;
        a.live.limit.set(Some(size - 1));
        a.push().await.unwrap();
        let blocked = &a.disk().state(&id)["dirty"];
        assert_eq!(blocked["mutationId"], original);
        assert_eq!(blocked["status"], "blocked");
        assert_eq!(blocked["blockedReason"], "file_too_large");
        assert_eq!(blocked["blockedEncryptedSizeBytes"], size);
        assert_eq!(blocked["blockedMaxFileSizeBytes"], size - 1);
        assert_eq!(a.upload_reads.get(), 0);
        a.live.limit.set(Some(size));
        a.sync().await.unwrap();
        assert_eq!(a.upload_reads.get(), 1);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("note.md").as_deref(), Some("payload"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn same_size_edits_refresh_blocked_metadata_without_a_matching_stat() {
    for source in [upload::StatSource::Full, upload::StatSource::SizeOnly] {
        async {
            let (a, b) = pair();
            a.edit("note.md", "old").await;
            let id = a.entry_id("note.md").await;
            a.disk().put("note.md", "new");
            a.touch();
            a.upload_stat.set(source);
            a.live.limit.set(Some(3));
            a.push().await.unwrap();
            let state = a.disk().state(&id);
            assert_eq!(state["dirty"]["blockedReason"], "file_too_large");
            assert_eq!(a.live.notices.get(), 1);
            assert_eq!(state["dirty"]["hash"], disk::hash(b"new"));
            let pending = a.vault.dirty(&id).await.unwrap().unwrap();
            let metadata = a.vault.pending_metadata(&pending).await.unwrap();
            assert_eq!(metadata.path, "note.md");
            assert_eq!(metadata.hash, Some(disk::hash(b"new")));
            assert_eq!(state["local"]["hash"], disk::hash(b"new"));
            assert_eq!(state["local"]["localSize"].as_f64(), Some(3.));
            assert!(state["local"]["localMtime"].is_null());
            assert_eq!(a.upload_reads.get(), 1);
            assert_eq!(a.remote.uploads.get(), 0);
            a.live.limit.set(None);
            a.sync().await.unwrap();
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("note.md").as_deref(), Some("new"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn incompatible_paths_are_blocked_before_reading() {
    async {
        let (a, _) = pair();
        a.edit("Notes/a:b.md", "body").await;
        let id = a.entry_id("Notes/a:b.md").await;
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        a.push().await.unwrap();
        assert_eq!(
            a.disk().state(&id)["dirty"]["blockedReason"],
            "incompatible_path"
        );
        assert_eq!(a.upload_reads.get(), 0);
        assert_eq!(a.remote.cursor.get(), 0);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn interrupt_finishes_started_uploads_and_restart_drains_only_the_remainder() {
    async {
        let (mut a, b) = pair();
        const COUNT: usize = 32;
        for i in 0..COUNT {
            a.disk().put(&format!("{i}.md"), &i.to_string());
        }
        a.scan().await.unwrap();
        a.remote.upload_gate.close();
        let started = {
            let mut push = Box::pin(a.push());
            assert!(push.as_mut().now_or_never().is_none());
            let started = a.remote.uploads.get();
            assert!((1..COUNT).contains(&started));
            a.interrupted.set(true);
            a.remote.upload_gate.open();
            assert_eq!(push.await.unwrap().mutations_pushed, started);
            started
        };
        assert_eq!(a.cursor(), started as u64);
        assert_eq!(a.vault.mutations().await.unwrap().len(), COUNT - started);
        a.interrupted.set(false);
        a.restart();
        a.push().await.unwrap();
        assert_eq!(a.remote.uploads.get(), COUNT);
        assert_eq!(a.cursor(), COUNT as u64);
        assert!(a.vault.mutations().await.unwrap().is_empty());
        b.pull(PullMode::Scheduled).await.unwrap();
        for i in 0..COUNT {
            assert_eq!(b.disk().text(&format!("{i}.md")), Some(i.to_string()));
        }
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn blocked_files_notify_once_even_when_a_sibling_commit_and_notification_fail() {
    for fail_notice in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            for path in ["a:b.md", "c:d.md", "good.md"] {
                a.edit(path, "body").await;
            }
            a.live.fail_commit.set(true);
            a.live.fail_notice.set(fail_notice);
            assert_eq!(a.push().await.err().unwrap(), "commit failed");
            assert_eq!(a.live.notices.get(), 1);
            for path in ["a:b.md", "c:d.md"] {
                let id = a.entry_id(path).await;
                assert_eq!(
                    a.disk().state(&id)["dirty"]["blockedReason"],
                    "incompatible_path"
                );
            }
            assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
            assert_eq!(a.live.notices.get(), 1);
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("good.md").as_deref(), Some("body"));
        });
    }
}

#[test]
fn replacing_the_store_before_a_batch_finishes_suppresses_the_old_notification() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        a.edit("a:b.md", "blocked").await;
        a.edit("good.md", "sent").await;
        let id = a.entry_id("a:b.md").await;
        a.commit_reply().close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(a.disk().state(&id)["dirty"]["status"], "blocked");
        a.engine.detach_store();
        a.commit_reply().open();
        assert!(push.await.is_err());
        assert_eq!(a.live.notices.get(), 0);
    });
}

#[test]
fn reattachment_discards_late_acknowledgements_and_retries_the_same_mutation() {
    for during_snapshot in [false, true] {
        crate::test_support::run_ready(async {
            let (a, b) = pair();
            a.edit("note.md", "sent").await;
            let id = a.entry_id("note.md").await;
            let before = a.disk().state(&id);
            let gate = if during_snapshot {
                &a.disk().gates.acceptance_read
            } else {
                a.commit_reply()
            };
            gate.close();
            let mut push = Box::pin(a.push());
            assert!(push.as_mut().now_or_never().is_none());
            assert_eq!(a.remote.cursor.get(), 1);
            let store = a.engine.detach_store().unwrap();
            a.engine.set_store(store, Default::default());
            gate.open();
            assert_eq!(push.await.err().as_deref(), Some("store changed"));
            assert_eq!(a.disk().state(&id), before);
            assert!(a.completed_uploads.borrow().is_empty());
            assert_eq!(a.cursor(), 0);
            a.push().await.unwrap();
            assert_eq!(a.remote.cursor.get(), 1);
            assert_eq!(a.remote.receipts.borrow().len(), 1);
            assert_eq!(a.cursor(), 1);
            assert!(a.disk().state(&id)["dirty"].is_null());
            b.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(b.disk().text("note.md").as_deref(), Some("sent"));
        });
    }
}

#[test]
fn changed_rules_preserve_the_server_ack_and_rebase_a_newer_edit_before_retry() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.edit("note.md", "sent").await;
        let id = a.entry_id("note.md").await;
        a.commit_reply().close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        a.edit("note.md", "newer").await;
        a.engine.core.invalidate();
        a.commit_reply().open();
        assert_eq!(push.await.err().as_deref(), Some("rules changed"));
        let state = a.disk().state(&id);
        assert_eq!(state["remote"]["revision"], 1);
        assert_eq!(state["dirty"]["baseRevision"], 1);
        assert_eq!(a.cursor(), 0);
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.remote.cursor.get(), 2);
        assert_eq!(b.disk().text("note.md").as_deref(), Some("newer"));
        assert!(a.copies().is_empty());
    });
}

#[test]
fn overlapping_stale_deletes_keep_each_vaults_key_and_store() {
    crate::test_support::run_ready(async {
        // Reuse device names, paths and entry IDs across two independently encrypted vaults.
        let prepare = async |key| {
            let remote = Rc::new(Remote::default());
            let a = Device::with_key("a", &remote, None, key);
            let b = Device::with_key("b", &remote, None, key);
            a.publish("note.md", "base").await;
            b.pull(PullMode::Scheduled).await.unwrap();
            let id = a.entry_id("note.md").await;
            a.remove("note.md").await;
            b.remove("note.md").await;
            b.push().await.unwrap();
            (a, id)
        };
        let (first, first_id) = prepare([7; 32]).await;
        let (second, second_id) = prepare([8; 32]).await;
        assert_eq!(first_id, second_id);
        let recover = async |device: &Device| {
            let stale = device.push().await.unwrap().stale_mutations;
            assert_eq!(stale.len(), 1);
            device
                .pull(PullMode::Recover(vec![stale[0].entry_id.clone()]))
                .await
                .unwrap();
            assert!(device.vault.mutations().await.unwrap().is_empty());
        };
        first.commit_reply().close();
        let mut pending = Box::pin(recover(&first));
        assert!(pending.as_mut().now_or_never().is_none());
        recover(&second).await;
        assert_eq!(first.vault.mutations().await.unwrap().len(), 1);
        first.commit_reply().open();
        pending.await;
    });
}

#[test]
fn upload_uses_the_stored_size_before_reading_when_stat_is_unavailable() {
    crate::test_support::run_ready(async {
        let (mut a, _) = pair();
        let body = "stored size";
        a.edit("note.md", body).await;
        a.upload_log = Some(upload::Log::default());
        a.upload_stat.set(upload::StatSource::Unavailable);
        a.push().await.unwrap();
        assert_eq!(
            *a.upload_log.unwrap().sizes.borrow(),
            [Some(body.len() as f64)]
        );
    })
}

#[test]
fn mixed_push_commits_in_order_and_replicates_the_encrypted_file() {
    crate::test_support::run_ready(async {
        let (mut a, b) = pair();
        a.publish("deleted.md", "old").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let deleted = a.entry_id("deleted.md").await;
        a.edit("new.md", "new body").await;
        let new = a.entry_id("new.md").await;
        let upsert = a.disk().state(&new)["dirty"].clone();
        let blob = upsert["blobId"].as_str().unwrap().to_owned();
        a.remove("deleted.md").await;
        // The fixture clock is fixed. Queue the delete later, so creation time wins over entry ID.
        let mut deletion = a.disk().state(&deleted)["dirty"].clone();
        deletion["createdAt"] = json!(deletion["createdAt"].as_f64().unwrap() + 1.);
        store::fixture::apply(
            a.disk().tables(),
            json!({"markDirty": {"mutation": deletion}}),
        )
        .unwrap();
        a.upload_log = Some(upload::Log::default());
        assert_eq!(a.push().await.unwrap().mutations_pushed, 2);
        for row in [&upsert, &deletion] {
            let sent = &a.remote.receipts.borrow()[row["mutationId"].as_str().unwrap()].0;
            assert_eq!(
                sent,
                &json!({
                    "entryId": row["entryId"],
                    "mutationId": row["mutationId"],
                    "op": row["op"],
                    "baseRevision": row["baseRevision"],
                    "blobId": row["blobId"],
                    "encryptedMetadata": row["encryptedMetadata"],
                })
            );
        }
        let log = a.upload_log.as_ref().unwrap();
        let counts = |p: &crate::Progress| (p.total_known, p.completed_entries, p.total_entries);
        assert_eq!(
            log.progress.borrow().first().map(counts),
            Some((false, 0, 0))
        );
        assert_eq!(log.progress.borrow().last().map(counts), Some((true, 2, 2)));
        assert_eq!(
            &a.remote.commit_order.borrow()[1..],
            &[new.as_str(), deleted.as_str()]
        );
        assert_eq!(a.remote.uploads.get(), 2);
        assert_eq!(
            *log.stages.borrow(),
            [
                "read started",
                "read completed",
                "verify started",
                "verify completed",
                "encrypt started",
                "encrypt completed",
                "upload",
                "commit started",
                "commit completed"
            ]
        );
        assert!(a.remote.blobs.borrow()[&blob].starts_with(b"SYNB"));
        assert!(a.vault.mutations().await.unwrap().is_empty());
        let state = a.disk().state(&new);
        assert_eq!(state["remote"]["revision"], 1);
        assert_eq!(state["remote"]["blobId"], blob);
        assert_eq!(state["remote"]["hash"], disk::hash(b"new body"));
        let removed = a.disk().state(&deleted);
        assert_eq!(removed["remote"]["revision"], 2);
        assert_eq!(removed["remote"]["deleted"], true);
        for key in ["blobId", "hash"] {
            assert_eq!(removed["remote"].get(key), Some(&Value::Null));
        }
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("new.md").as_deref(), Some("new body"));
        assert_eq!(b.disk().text("deleted.md"), None);
        assert_eq!(
            b.disk().state(&new)["remote"]["hash"],
            disk::hash(b"new body")
        );
    })
}

#[test]
fn acknowledging_an_earlier_upload_preserves_the_newer_blocked_mutation() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.edit("note.md", "first").await;
        let id = a.entry_id("note.md").await;
        a.commit_reply().close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());

        a.edit("note.md", "edited after dispatch").await;
        // This mutation was evaluated against a lower file-size limit while
        // the earlier revision's acknowledgement was outstanding.
        let mut later = a.disk().state(&id)["dirty"].clone();
        later["status"] = json!("blocked");
        later["blockedReason"] = json!("file_too_large");
        later["blockedEncryptedSizeBytes"] = json!(128);
        later["blockedMaxFileSizeBytes"] = json!(100);
        store::fixture::apply(a.disk().tables(), json!({"markDirty": {"mutation": later}}))
            .unwrap();
        a.commit_reply().open();
        push.await.unwrap();

        let state = a.disk().state(&id);
        assert_eq!(state["remote"]["revision"], 1);
        let queued = &state["dirty"];
        assert_eq!(queued["baseRevision"], 1);
        for field in [
            "entryId",
            "mutationId",
            "blobId",
            "hash",
            "createdAt",
            "status",
            "blockedReason",
            "blockedEncryptedSizeBytes",
            "blockedMaxFileSizeBytes",
        ] {
            assert_eq!(queued[field], later[field], "{field}");
        }
        assert_ne!(queued["encryptedMetadata"], later["encryptedMetadata"]);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text("note.md").as_deref(), Some("first"));
    });
}
