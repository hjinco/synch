//! Exercise the shared byte budget with actual encrypted files, including
//! errors where a waiting worker needs a completed worker to release memory.
use super::*;
use crate::test_support::run_ready;
use sync_resources::memory::Reservation as _;

fn limited(bytes: f64) -> Device {
    Device::with_budget("limited", &Rc::new(Remote::default()), Some(bytes))
}

fn assert_released(device: &Device) {
    let budget = device.disk().budget();
    assert_eq!(budget.pending(), 0);
    budget
        .exclusive()
        .now_or_never()
        .expect("leaked reservation")
        .unwrap()
        .release();
}

async fn populated(count: usize, limit: f64) -> Device {
    let a = Device::new("sender", &Rc::new(Remote::default()));
    for i in 0..count {
        a.edit(&format!("{i:02}.md"), &"a".repeat(64)).await;
    }
    a.push().await.unwrap();
    Device::with_budget("receiver", &a.remote, Some(limit))
}

#[test]
fn known_download_holds_the_budget_until_apply_finishes() {
    let stored = crate::blob::StoredBytes(crate::crypto::encrypted_blob_size(64) as u64);
    let working = crate::blob::WholeV2Sizes::download_working_bytes(stored).0;
    for limit in [working, 1.] {
        run_ready(async {
            let b = populated(3, limit).await;
            b.vault.gates.write.close();
            let mut pull = Box::pin(b.pull(PullMode::Scheduled));
            assert!(pull.as_mut().now_or_never().is_none());
            assert_eq!(b.vault.trace.downloads.borrow().len(), 1);
            assert!(b.disk().budget().pending() > 0);
            assert_eq!(b.cursor(), 0);
            b.vault.gates.write.open();
            pull.await.unwrap();
            assert_eq!(b.vault.trace.downloads.borrow().len(), 3);
            assert_eq!(b.cursor(), 3);
            assert_released(&b);
        })
    }
}

#[test]
fn legacy_downloads_run_in_parallel_then_charge_actual_bytes() {
    for concurrency in [2, 10] {
        run_ready(async {
            let b = populated(concurrency + 1, 1.).await;
            for entry in b.remote.entries.borrow_mut().values_mut() {
                entry.blob_size = None;
            }
            b.download().close();
            b.vault.gates.write.close();
            let mut pull = Box::pin(b.pull_with(
                PullMode::Scheduled,
                Options {
                    concurrency,
                    ..options()
                },
            ));
            assert!(pull.as_mut().now_or_never().is_none());
            assert_eq!(b.vault.trace.downloads.borrow().len(), concurrency);
            // Before sizes arrive the parallel reads reserve zero bytes.
            let budget = b.disk().budget();
            budget
                .request(1.)
                .now_or_never()
                .unwrap()
                .unwrap()
                .release();
            b.download().open();
            assert!(pull.as_mut().now_or_never().is_none());
            assert_eq!(b.vault.trace.downloads.borrow().len(), concurrency);
            // The same request now waits for the actual payloads to be applied.
            assert!(budget.request(1.).now_or_never().is_none());
            b.vault.gates.write.open();
            pull.await.unwrap();
            assert_eq!(b.vault.trace.downloads.borrow().len(), concurrency + 1);
            assert_eq!(b.disk().text("02.md"), Some("a".repeat(64)));
            assert_released(&b);
        })
    }
}

#[test]
fn wrong_ciphertext_size_releases_waiters_before_any_write() {
    run_ready(async {
        let b = populated(3, 1.).await;
        for entry in b.remote.entries.borrow_mut().values_mut() {
            entry.blob_size = Some(96.);
        }
        assert!(
            b.pull(PullMode::Scheduled)
                .await
                .unwrap_err()
                .contains("blob size does not match")
        );
        assert!(b.disk().trace.writes.borrow().is_empty());
        assert_eq!(b.cursor(), 0);
        assert_released(&b);
    })
}

#[test]
fn failed_write_releases_the_window_and_retry_skips_committed_files() {
    run_ready(async {
        let b = populated(3, 1.).await;
        b.disk().fail.write.set(Some("01.md"));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_released(&b);
        assert_eq!(b.cursor(), 0);
        let id = b.entry_id("00.md").await;
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 1);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(
            b.vault
                .trace
                .downloads
                .borrow()
                .iter()
                .filter(|item| **item == id)
                .count(),
            1
        );
        assert_eq!(b.cursor(), 3);
        assert_released(&b);
    })
}

#[test]
fn push_flushes_without_a_timer_and_releases_ready_files_on_commit_failure() {
    for fail in [false, true] {
        run_ready(async {
            let a = limited(300.);
            for (i, size) in [20, 80, 10, 10].into_iter().enumerate() {
                let ext = if fail { "bin" } else { "md" };
                a.edit(&format!("{i}.{ext}"), &"a".repeat(size)).await;
            }
            a.live.fail_commit.set(fail);
            if fail {
                assert_eq!(a.push().await.err().unwrap(), "commit failed");
                assert_eq!(a.vault.mutations().await.unwrap().len(), 4);
                assert_released(&a);
            }
            let reads = a.upload_reads.get();
            assert_eq!(a.push().await.unwrap().mutations_pushed, 4);
            assert_eq!(a.upload_reads.get() - reads, 4);
            assert_eq!(a.cursor(), 4);
            assert!(a.vault.mutations().await.unwrap().is_empty());
            assert_released(&a);
        })
    }
}

#[test]
fn upload_failure_releases_the_budget_for_retry() {
    run_ready(async {
        let a = limited(1.);
        a.edit("note.md", "retry").await;
        a.live.fail_upload.set(Some("failed upload"));
        assert_eq!(a.push().await.err().unwrap(), "failed upload");
        assert_released(&a);
        assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        assert_released(&a);
    })
}

#[test]
fn recovery_waits_for_exclusive_memory_before_loading_the_journal_once() {
    run_ready(async {
        let a = limited(1024.);
        let body = "a".repeat(5 * 1024 * 1024);
        a.live
            .limit
            .set(Some(crate::crypto::encrypted_blob_size(body.len()) as u64));
        a.edit("picture.bin", &body).await;
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        let b = Device::with_budget("receiver", &a.remote, Some(1024.));
        b.disk().fail.truncate_write.set(Some(3));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "interrupted write"
        );
        assert_eq!(b.disk().journals.borrow().len(), 1);
        let held = b.disk().budget().request(1.).await.unwrap();
        let device = &b;
        let mut recovery = Box::pin(device.recover());
        assert!(recovery.as_mut().now_or_never().is_none());
        assert_eq!(b.disk().budget().pending(), 1);
        assert_eq!(b.disk().trace.journal_reads.get(), 0);
        held.release();
        recovery.await.unwrap();
        assert_eq!(b.disk().trace.journal_reads.get(), 1);
        assert_eq!(b.disk().text("picture.bin").as_deref(), Some(body.as_str()));
        let conflicts = b.disk().trace.conflicts.borrow();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(
            b.disk()
                .text(conflicts[0].conflict_path.as_deref().unwrap())
                .as_deref(),
            Some("aaa")
        );
        assert!(b.disk().journals.borrow().is_empty());
        assert_released(&b);
    })
}

#[test]
fn active_pull_and_push_share_one_device_budget() {
    run_ready(async {
        let b = populated(1, 1.).await;
        b.edit("outgoing.md", "local").await;
        b.vault.gates.write.close();
        let mut pull = Box::pin(b.pull(PullMode::Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        let mut push = Box::pin(b.push());
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(b.disk().budget().pending(), 1);
        assert_eq!(b.upload_reads.get(), 0);
        b.vault.gates.write.open();
        let (pulled, pushed) = futures_util::future::join(pull, push).await;
        pulled.unwrap();
        assert_eq!(pushed.unwrap().mutations_pushed, 1);
        assert_eq!(b.upload_reads.get(), 1);
        assert_eq!(b.disk().text("00.md"), Some("a".repeat(64)));
        assert_released(&b);
    })
}

#[test]
fn retry_persists_a_decryptable_merge_base_even_after_ciphertext_eviction() {
    for evict in [false, true] {
        run_ready(async {
            let a = limited(4096.);
            a.edit("note.md", "note body").await;
            let id = a.entry_id("note.md").await;
            a.live.fail_commit.set(true);
            assert_eq!(a.push().await.err().unwrap(), "commit failed");
            assert_eq!(a.cursor(), 0);
            let dirty = a.disk().state(&id)["dirty"].clone();
            let cached = || {
                a.retry_cache.get(
                    VAULT_ID,
                    dirty["blobId"].as_str().unwrap(),
                    dirty["encryptedMetadata"].as_str().unwrap(),
                )
            };
            assert!(cached().is_some());
            let reads = a.upload_reads.get();
            if evict {
                a.disk().budget().request(4096.).await.unwrap().release();
            }
            assert_eq!(cached().is_none(), evict);
            assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
            assert_eq!(a.remote.uploads.get(), 1);
            // A cache hit still verifies the current file before committing.
            assert_eq!(a.upload_reads.get() - reads, 1);
            assert!(cached().is_none());
            let state = a.disk().state(&id);
            let blob = state["remote"]["blobId"].as_str().unwrap();
            let (hash, bytes) = a.disk().cached.borrow()[blob].clone();
            assert_eq!(hash, disk::hash(b"note body"));
            if !evict {
                assert_eq!(bytes, a.remote.blobs.borrow()[blob]);
            }
            let host = &a.vault.encrypted.as_ref().unwrap().host;
            assert_eq!(
                host.context
                    .cipher
                    .decrypt_blob(&bytes, blob)
                    .await
                    .unwrap(),
                b"note body"
            );
            assert_released(&a);
        });
    }
}

#[test]
fn canceling_a_waiting_upload_preserves_the_mutation_without_reading_the_file() {
    run_ready(async {
        let a = limited(1.);
        a.edit(PATH, "pending").await;
        let id = a.entry_id(PATH).await;
        let pending = a.disk().state(&id)["dirty"].clone();
        let budget = a.disk().budget();
        let held = budget.exclusive().await.unwrap();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        assert_eq!(budget.pending(), 1);
        budget.cancel("disposed".into());
        assert_eq!(push.await.err().unwrap(), "disposed");
        assert_eq!(a.upload_reads.get(), 0);
        assert_eq!(a.disk().state(&id)["dirty"], pending);
        held.release();
    })
}

#[test]
fn queued_ciphertext_consumes_budget_until_dispatch_or_interruption() {
    for capacity in [12, 13] {
        run_ready(async {
            let working = crate::blob::WholeV2Sizes::for_upload(crate::blob::LogicalBytes(64.))
                .upload_working_bytes()
                .0;
            // With twelve active PUTs the next reader either waits for memory
            // or holds ciphertext. Neither case may start a new read after yield.
            let a = limited(capacity as f64 * working);
            for i in 0..26 {
                a.edit(&format!("{i:02}.md"), &"x".repeat(64)).await;
            }
            a.remote.upload_gate.close();
            let mut push = Box::pin(a.push());
            assert!(push.as_mut().now_or_never().is_none());
            assert_eq!(a.remote.uploads.get(), 12);
            assert_eq!(a.upload_reads.get(), capacity);
            assert_eq!(a.disk().budget().pending(), 13 - capacity);
            assert!(a.disk().budget().request(1.).now_or_never().is_none());
            a.reading.close();
            a.interrupted.set(true);
            a.remote.upload_gate.open();
            let result = push
                .now_or_never()
                .expect("interruption must discard the queued file without starting a new read")
                .unwrap();
            assert_eq!(a.upload_reads.get(), capacity);
            a.reading.open();
            assert!(result.has_more);
            assert_eq!(result.mutations_pushed, 12);
            assert_eq!(a.remote.uploads.get(), 12);
            assert_released(&a);
            a.interrupted.set(false);
            assert_eq!(a.push().await.unwrap().mutations_pushed, 14);
            assert_eq!(a.remote.uploads.get(), 26);
            assert_released(&a);
        });
    }
}

#[test]
fn interruption_cancels_exclusive_upload_waiting_behind_another_owner() {
    run_ready(async {
        let working = crate::blob::WholeV2Sizes::for_upload(crate::blob::LogicalBytes(64.))
            .upload_working_bytes()
            .0;
        let a = limited(12. * working + 1.);
        for i in 0..12 {
            a.edit(&format!("{i:02}.md"), &"x".repeat(64)).await;
        }
        a.edit("large.md", &"x".repeat(4096)).await;
        let budget = a.disk().budget();
        let other = budget.request(1.).await.unwrap();
        a.remote.upload_gate.close();
        let mut push = Box::pin(a.push());
        assert!(push.as_mut().now_or_never().is_none());
        // The oversized file may precede some notes in store order.
        let started = a.remote.uploads.get();
        assert!(started <= 12);
        assert!(budget.pending() > 0);
        a.interrupted.set(true);
        a.remote.upload_gate.open();
        let result = push
            .now_or_never()
            .expect("must not wait for the unrelated lease")
            .unwrap();
        assert_eq!(result.mutations_pushed, started);
        assert!(result.has_more);
        assert_eq!(budget.pending(), 0);
        assert_eq!(a.upload_reads.get(), started);
        other.release();
        assert_released(&a);
        a.interrupted.set(false);
        assert_eq!(a.push().await.unwrap().mutations_pushed, 13 - started);
    });
}
