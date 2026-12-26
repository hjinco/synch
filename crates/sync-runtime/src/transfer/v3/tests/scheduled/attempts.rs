use super::*;
use crate::test_support::faults::Point;
use futures_util::FutureExt;

fn draft(client: &Client, bytes: &[u8]) {
    client.write(bytes);
    let blocks = client.blocks();
    let write = block_on(blocks.new_draft(id(2), PATH, FileDigest::of(bytes))).unwrap();
    block_on(blocks.write_block(write)).unwrap();
}

fn offline_edit(
    a: &Client,
    base: &Row,
    hash: &str,
    length: usize,
) -> Result<mutation::Prepared, String> {
    block_on(
        EditIntent {
            entry_id: &base.entry_id,
            remote_path: PATH,
            base: Some(base),
            edit: Edit::Upsert {
                local_path: PATH,
                hash,
                previous: Some(base),
                stat: Some(store::Stat {
                    size: length as f64,
                    mtime: 34.,
                }),
            },
        }
        .prepare(&Local(a), None),
    )
}

#[test]
fn reopening_projects_the_exact_dispatch_without_changing_the_store() {
    use store::UploadPhase;
    use sync_core::planner::state::Publication;
    use sync_core::{Mutation, publication::Phase};
    for (barrier, phase, expected) in [
        (1, None, Phase::Queued),
        (2, Some(UploadPhase::Planning), Phase::Queued),
        (3, Some(UploadPhase::Sending), Phase::Sending),
        (4, Some(UploadPhase::Committing), Phase::Submitted),
    ] {
        let server = Rc::default();
        let client = Client::new(&server);
        draft(&client, b"on disk");
        client
            .0
            .tables
            .faults
            .pause(Point::BeforeEntryCommit, barrier);
        let queue = client.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        client
            .0
            .tables
            .faults
            .assert_paused(Point::BeforeEntryCommit);
        let original = client.state();
        drop(push);
        let recovered = stale::restart(&client);
        let state = recovered.state();
        assert_eq!(state, original);
        let pending = state.dirty.as_ref().unwrap();
        assert_eq!(pending.upload_phase(), phase);
        let operation = Mutation(u128::from_be_bytes(state.upload_id().unwrap().bytes()));
        assert_eq!(
            crate::execution::observation::pending(&state, id(1))
                .map(|pending| pending.map(|p| p.publication)),
            Ok(Some(Publication::Block {
                operation,
                phase: expected
            })),
        );
        if phase.is_some() {
            assert!(crate::execution::observation::pending(&state, id(8)).is_err());
        }
        assert_eq!(recovered.state(), original);
    }
}

#[test]
fn offline_drafts_reject_noncanonical_hashes_before_allocating_a_root() {
    let a = Client::new(&Rc::default());
    a.push(0, b"base").unwrap();
    let base = Row::from(a.state().remote.unwrap());
    let before = a.0.next.get();
    for hash in ["AB".repeat(32), "ab".repeat(31), "zz".repeat(32)] {
        assert!(offline_edit(&a, &base, &hash, 4).is_err());
        assert_eq!(a.0.next.get(), before);
    }
}

#[test]
fn offline_and_recovery_drafts_seal_the_same_file_at_the_block_boundary() {
    use sync_content::v3::MAX_BLOCK;
    let a = Client::new(&Rc::default());
    a.push(0, b"base").unwrap();
    let blocks = a.blocks();
    let base = Row::from(a.state().remote.unwrap());
    for (length, kind) in [
        (0, "block"),
        (MAX_BLOCK, "block"),
        (MAX_BLOCK + 1, "manifest"),
    ] {
        let file = FileDigest {
            length: length as u64,
            sha256: [42; 32],
        };
        let hash = digest(&file.sha256);
        let offline = offline_edit(&a, &base, &hash, length).unwrap();
        let mut recovered: StateInput = a.state().into();
        block_on(blocks.draft_edit(&mut recovered, id(2), PATH, file)).unwrap();
        let local = recovered.local.unwrap();
        assert_eq!(offline.local.local_mtime, Some(34.));
        assert_eq!(local.local_mtime, None);
        assert_eq!(local.local_size, None);
        let offline = store::Mutation::from(offline.dirty);
        let recovered = recovered.dirty.unwrap();
        assert_ne!(offline.mutation_id, recovered.mutation_id);
        assert_ne!(offline.v3, recovered.v3);
        for draft in [offline, recovered] {
            assert_eq!(draft.base_v3, base.v3);
            assert_eq!(draft.base_revision, 1);
            assert_eq!(draft.hash.as_ref(), Some(&hash));
            let root = draft.v3.unwrap().content_ref.unwrap();
            assert_eq!(root.root_kind(), kind);
            let revision = Revision {
                entry_id: id(2),
                revision: 2,
                op: Operation::Upsert,
                content_ref: Some(root),
            };
            let (_, meta) = block_on(
                a.cipher()
                    .v3(id(1), KeyVersion::MIN)
                    .reopen_for_commit(revision, &draft.encrypted_metadata),
            )
            .unwrap();
            assert_eq!(meta.path, PATH);
            assert_eq!(meta.file(), Some(file));
        }
    }
}

#[test]
fn excluding_a_v3_draft_preserves_the_exact_queued_mutation() {
    let client = Client::new(&Rc::default());
    draft(&client, b"private");
    let before = client.state();
    client.0.excluded.replace(vec!["notes/".into()]);
    super::scan::scan(&client);
    assert_eq!(client.state(), before);
}

#[test]
fn a_new_direct_file_only_needs_the_two_live_digest_checks() {
    use sync_content::v3::MIN_BLOCK;
    for length in [0, 4096, MIN_BLOCK, MIN_BLOCK + 1] {
        let server = Rc::default();
        let client = Client::with_budget(&server, pricing::mobile(64 << 20));
        client.0.upload_limit.set(u32::MAX.into());
        client.budget().enable_metrics();
        let bytes = vec![42; length];
        draft(&client, &bytes);
        let draft_root = client.state().local.unwrap().v3.unwrap().content_ref;
        let report = crate::test_support::run_ready(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        let timing = client.budget().metrics().unwrap().stage_timings.unwrap();
        let state = client.state();
        let root = state.base.v3.unwrap().content_ref;
        assert_ne!(root, draft_root);
        assert_eq!(
            state.base.hash,
            Some(digest(&FileDigest::of(&bytes).sha256))
        );
        if length <= MIN_BLOCK {
            assert!(matches!(root, Some(ContentRef::Block(_))));
            assert_eq!(timing.read_and_hash.calls, 2);
            assert_eq!(server.manifest.range_reads.get(), 0);
        } else {
            assert_eq!(timing.read_and_hash.calls, 3);
        }
        assert_eq!(client.budget().usage().reserved, 0.);
    }
}

#[test]
fn compact_seals_combine_cpu_work_without_skipping_live_reads() {
    let stages = |length: usize, snapshot: bool| {
        let server = Rc::default();
        let client = Client::with_budget(&server, pricing::mobile(64 << 20));
        if snapshot {
            client.0.upload_limit.set(u32::MAX.into());
        }
        draft(&client, &vec![32; length]);
        client.budget().enable_metrics();
        let report = crate::test_support::run_ready(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert_eq!(server.manifest.range_reads.get(), usize::from(!snapshot));
        let timing = client.budget().metrics().unwrap().stage_timings.unwrap();
        assert_eq!(timing.read_and_hash.calls, 2);
        (timing.cpu.calls, timing.disk.calls)
    };
    let limit = crate::transfer::v3::pricing::BATCH_BYTES as usize;
    let snapshot = stages(limit, true);
    let ranges = stages(limit, false);
    let split = stages(limit + 1, true);
    assert_eq!(stages(0, true), snapshot);
    assert_eq!(snapshot.0 + 2, split.0);
    assert_eq!(snapshot.0, ranges.0);
    assert_eq!(snapshot.1 + 1, ranges.1);
}

#[test]
fn a_same_length_replacement_cannot_be_sent_under_the_scanned_digest() {
    let server = Rc::default();
    let client = Client::new(&server);
    draft(&client, b"note");
    client.write(b"save");
    assert_eq!(
        block_on(client.queue().push(vec![], || false))
            .err()
            .as_deref(),
        Some("Upload source changed")
    );
    assert_eq!(server.puts.get(), 0);
    assert!(server.commits.borrow().is_empty());
    assert_eq!(client.received(), b"save");
    let state = client.state();
    assert!(state.editable_v3(crate::VAULT_KEY_VERSION));
    assert_eq!(state.local.unwrap().local_mtime, None);
    client.edit(b"save");
    assert_eq!(
        block_on(client.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(
        client.state().base.hash,
        Some(digest(&FileDigest::of(b"save").sha256))
    );
}

#[test]
fn a_direct_create_rechecks_the_queued_draft_before_opening_the_file() {
    let server = Rc::default();
    let client = Client::new(&server);
    draft(&client, b"note");
    let old = client.state();
    client.edit(b"save");
    let current = client.state();
    let result = block_on(client.blocks().push_checked(
        id(2),
        PATH,
        0,
        FileDigest::of(b"note"),
        Some((&old, sync_core::planner::push::Body::Seal)),
        false,
    ));
    assert!(result.is_err());
    assert_eq!(client.0.snapshot_reads.get(), 0);
    assert_eq!(client.state(), current);
    assert!(server.requests.borrow().is_empty());
}

#[test]
fn interrupted_scans_and_completed_declarations_are_unsent_until_dispatch() {
    for point in [Point::UploadScan, Point::BeforeEntryCommit] {
        let server = Rc::default();
        let first = Client::new(&server);
        let bytes = manifests::sample();
        draft(&first, &bytes);
        first
            .0
            .tables
            .faults
            .pause(point, if point == Point::UploadScan { 1 } else { 2 });
        let queue = first.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        first.0.tables.faults.assert_paused(point);
        let stored = first.state();
        assert!(stored.editable_v3(crate::VAULT_KEY_VERSION));
        assert!(stored.matches_upload(first.blocks().vault));
        let pending = stored.dirty.unwrap();
        let attempt = pending.upload_attempt().unwrap();
        assert_eq!(attempt["phase"], "planning");
        assert_eq!(attempt["partition"], sync_content::v3::PARTITION_VERSION);
        assert_eq!(attempt["operation"], pending.mutation_id);
        assert_eq!(pending.hash, Some(digest(&FileDigest::of(&bytes).sha256)));
        assert_eq!(
            first.0.tables.uploads.borrow().is_empty(),
            point == Point::UploadScan
        );
        assert!(server.status.borrow().is_null());
        drop(push);
        let next = stale::restart(&first);
        if point == Point::UploadScan {
            next.edit(b"newer");
        }
        let report = block_on(next.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert_ne!(server.commit.borrow()["mutationId"], pending.mutation_id);
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(&next.received()).sha256))
        );
        assert!(next.state().dirty.is_none());
        assert!(next.0.tables.uploads.borrow().is_empty());
    }
}

#[test]
fn a_late_scan_cannot_dispatch_after_the_file_was_replaced() {
    let server = Rc::default();
    let client = Client::new(&server);
    draft(&client, &manifests::sample());
    client.0.tables.faults.pause(Point::UploadScan, 1);
    let queue = client.queue();
    let mut push = Box::pin(queue.push(vec![], || false));
    assert!(push.as_mut().now_or_never().is_none());
    client.0.tables.faults.assert_paused(Point::UploadScan);
    client.edit(b"replacement");
    let updated = client.state();
    assert!(updated.dirty.as_ref().unwrap().upload_attempt().is_none());
    client.0.tables.faults.resume();
    assert!(block_on(push).is_err());
    assert!(server.status.borrow().is_null());
    assert_eq!(client.state(), updated);
    assert!(client.0.tables.uploads.borrow().is_empty());
}

#[test]
fn interrupted_commit_replays_only_the_exact_receipt_after_restart() {
    for bytes in [b"note".to_vec(), manifests::sample()] {
        let server = Rc::default();
        let first = Client::new(&server);
        draft(&first, &bytes);
        first.0.tables.faults.pause(Point::ServerCommitted, 1);
        let queue = first.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        first.0.tables.faults.assert_paused(Point::ServerCommitted);
        let pending = first.state().dirty.unwrap();
        assert!(!pending.queued_block());
        assert_eq!(pending.upload_phase(), Some(store::UploadPhase::Committing));
        assert_eq!(server.commit.borrow()["mutationId"], pending.mutation_id);
        let puts = (server.puts.get(), server.manifest.writes.borrow().len());
        drop(push);
        server.receipt.replace(Some(server.commit.take()));
        server.status_error.set(Some("upload_not_found"));
        let next = stale::restart(&first);
        assert_eq!(
            block_on(next.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert!(server.receipt.borrow().is_none());
        assert_eq!(
            puts,
            (server.puts.get(), server.manifest.writes.borrow().len())
        );
        assert!(next.state().dirty.is_none());
        assert_eq!(next.state().base.revision, 1);
        assert!(next.0.tables.uploads.borrow().is_empty());
    }
}

#[test]
fn changed_source_reopens_only_a_proven_precommit_transfer() {
    for (bytes, open) in [
        (b"note".to_vec(), true),
        (b"note".to_vec(), false),
        (manifests::sample(), false),
    ] {
        let server = Rc::default();
        let first = Client::new(&server);
        draft(&first, &bytes);
        if open {
            server.open.set(true);
        } else {
            // Stop after the final PUT and before the commit marker.
            first.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
        }
        assert!(block_on(first.queue().push(vec![], || false)).is_err());
        assert!(first.state().sending());
        assert!(server.commit.borrow().is_null());
        let next = stale::restart(&first);
        next.write(b"save");
        server.open.set(false);
        let _ = block_on(next.queue().push(vec![], || false));
        assert!(server.cancelled.get());
        assert!(next.state().editable_v3(crate::VAULT_KEY_VERSION));
        assert!(next.0.tables.uploads.borrow().is_empty());
        assert!(server.commit.borrow().is_null());
        next.edit(b"save");
        assert_eq!(
            block_on(next.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(b"save").sha256))
        );
    }
}

#[test]
fn undoing_an_interrupted_rename_cancels_the_transfer_before_rescanning() {
    for bytes in [b"edited".to_vec(), manifests::sample()] {
        let (_, first) = changes::pair();
        let server = &first.0.server;
        let moved = "moved.md";
        first.change(Some((moved, &bytes)));
        first.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
        assert!(block_on(first.queue().push(vec![], || false)).is_err());
        let dispatched = first.state();
        assert!(dispatched.sending());
        let next = stale::restart(&first);
        next.writer().files.borrow_mut().remove(moved);
        next.write(&bytes);
        scan::scan(&next);
        assert_eq!(next.state(), dispatched);
        if bytes.len() <= sync_content::v3::MIN_BLOCK {
            server.cancel_error.set(true);
            assert_eq!(
                block_on(next.queue().push(vec![], || false))
                    .err()
                    .as_deref(),
                Some("lost cancellation")
            );
            assert_eq!(next.state(), dispatched);
            assert_eq!(server.commits.borrow().len(), 1);
            server.cancel_error.set(false);
        }
        assert_eq!(
            block_on(next.queue().push(vec![], || false))
                .err()
                .as_deref(),
            Some("Upload source changed")
        );
        assert!(server.cancelled.get());
        assert!(next.state().editable_v3(crate::VAULT_KEY_VERSION));
        assert!(next.0.tables.uploads.borrow().is_empty());
        assert_eq!(server.commits.borrow().len(), 1);
        let result = block_on(next.queue().push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, 1);
        assert_eq!(server.commits.borrow().len(), 2);
        assert_eq!(next.state().base.path.as_deref(), Some(PATH));
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(&bytes).sha256))
        );
        assert!(next.state().dirty.is_none());
        assert_eq!(next.received(), bytes);
        assert!(!next.writer().files.borrow().contains_key(moved));
    }
}

#[test]
fn a_move_during_an_old_precommit_upload_keeps_the_published_id() {
    let (_, first) = changes::pair();
    let server = &first.0.server;
    first.change(Some(("middle.md", b"edited")));
    first.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
    assert!(block_on(first.queue().push(vec![], || false)).is_err());
    let dispatched = first.state();
    assert!(dispatched.sending());

    let next = stale::restart(&first);
    next.0
        .now
        .set(dispatched.dirty.as_ref().unwrap().created_at as u64 + 86_400_000);
    next.writer().files.borrow_mut().remove("middle.md");
    next.write_at("final.md", b"edited");
    scan::scan(&next);
    assert_eq!(next.state(), dispatched);
    assert!(
        block_on(store::local_at(&next.0.tables, "final.md"))
            .unwrap()
            .is_none()
    );

    assert_eq!(
        block_on(next.queue().push(vec![], || false))
            .err()
            .as_deref(),
        Some("Upload source changed")
    );
    assert!(server.cancelled.get());
    let result = block_on(next.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(next.state().base.path.as_deref(), Some("final.md"));
    assert_eq!(next.state().base.revision, 2);
    assert_eq!(server.commit.borrow()["entryId"], dispatched.entry_id);
    assert_eq!(next.writer().files.borrow()["final.md"], b"edited");
}

#[test]
fn an_undone_rename_in_the_commit_gap_needs_a_definitive_receipt() {
    for accepted in [false, true] {
        let (_, first) = changes::pair();
        let server = &first.0.server;
        let moved = "moved.md";
        first.change(Some((moved, b"edited")));
        if accepted {
            server.lose_ack.set(true);
        } else {
            first.0.tables.faults.fail(Point::EntryStored, 3);
        }
        assert!(block_on(first.queue().push(vec![], || false)).is_err());
        let pending = first.state();
        assert!(pending.committing());
        let next = stale::restart(&first);
        next.writer().files.borrow_mut().remove(moved);
        next.write(b"edited");
        scan::scan(&next);
        assert_eq!(next.state(), pending);
        if accepted {
            server.receipt.replace(Some(server.commit.take()));
        } else {
            server.reject_once.set(Some("invalid_upload"));
        }
        let result = block_on(next.queue().push(vec![], || false));
        assert!(server.cancelled.get());
        assert!(server.receipt.borrow().is_none());
        if accepted {
            assert_eq!(result.unwrap().mutations_pushed, 1);
            assert_eq!(next.state().base.path.as_deref(), Some(moved));
            assert_eq!(next.state().base.revision, 2);
        } else {
            assert_eq!(result.err().as_deref(), Some("Upload source changed"));
            assert_eq!(next.state().base.path.as_deref(), Some(PATH));
            assert_eq!(next.state().base.revision, 1);
        }
        assert_eq!(
            block_on(next.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(next.state().base.path.as_deref(), Some(PATH));
        assert_eq!(next.state().base.revision, if accepted { 3 } else { 2 });
        assert!(next.state().dirty.is_none());
        assert_eq!(next.received(), b"edited");
        assert!(!next.writer().files.borrow().contains_key(moved));
    }
}

#[test]
fn a_save_skipped_during_dispatch_is_rescanned_when_the_upload_is_reopened() {
    for (bytes, committing, cancelled) in [
        (b"note".to_vec(), false, true),
        (b"note".to_vec(), true, false),
        (manifests::sample(), false, false),
    ] {
        let server = Rc::default();
        let first = Client::new(&server);
        draft(&first, &bytes);
        let point = if committing {
            Point::EntryStored
        } else {
            Point::BeforeEntryCommit
        };
        first.0.tables.faults.fail(point, 3);
        assert!(block_on(first.queue().push(vec![], || false)).is_err());
        let next = stale::restart(&first);
        let saved = b"a longer replacement";
        next.write(saved);
        scan::scan(&next);
        assert_eq!(next.state(), first.state());
        if committing {
            server.reject_once.set(Some("upload_expired"));
        }
        let scans = Cell::new(0);
        let scan = async || {
            assert_eq!(next.budget().usage().reserved, 0.);
            scans.set(scans.get() + 1);
            scan::rescan(&next).await
        };
        if cancelled {
            // Drop the task after reopening the upload, before the rescan.
            next.0.tables.faults.pause(Point::EntryStored, 1);
            let queue = next.queue();
            let mut push = Box::pin(queue.push(vec![], || false));
            assert!(push.as_mut().now_or_never().is_none());
            next.0.tables.faults.assert_paused(Point::EntryStored);
        } else {
            let report = block_on(next.queue().push_with_scan(vec![], || false, scan)).unwrap();
            assert_eq!(report.mutations_pushed, 0);
            assert!(report.has_more);
            assert_eq!(scans.get(), 1);
            assert_eq!(
                next.state().dirty.unwrap().hash,
                Some(digest(&FileDigest::of(saved).sha256))
            );
        }
        assert!(server.cancelled.get());
        assert!(next.state().dirty.unwrap().queued_block());
        let report = block_on(next.queue().push_with_scan(vec![], || false, scan)).unwrap();
        assert_eq!(scans.get(), 1);
        assert_eq!(report.mutations_pushed, 1);
        assert_eq!(
            next.state().base.hash,
            Some(digest(&FileDigest::of(saved).sha256))
        );
        assert!(next.state().dirty.is_none());
        assert_eq!(next.received(), saved);
    }
}

#[test]
fn a_save_while_cancelling_a_cache_miss_survives_interrupted_replanning() {
    let server = Rc::default();
    let first = Client::new(&server);
    draft(&first, b"note");
    server.open.set(true);
    assert!(block_on(first.queue().push(vec![], || false)).is_err());
    let next = stale::restart(&first);
    server.open.set(false);
    let saved = b"saved while cancelling";
    let faults = &next.0.tables.faults;
    faults.pause(Point::BeforeEntryCommit, 1);
    {
        let queue = next.queue();
        let mut push = Box::pin(queue.push(vec![], || false));
        assert!(push.as_mut().now_or_never().is_none());
        faults.assert_paused(Point::BeforeEntryCommit);
        assert!(server.cancelled.get());
        assert!(next.state().sending());
        next.write(saved);
        faults.resume();
        faults.pause(Point::EntryStored, 1);
        assert!(push.as_mut().now_or_never().is_none());
        faults.assert_paused(Point::EntryStored);
    }
    assert_eq!(
        next.state().dirty.unwrap().upload_phase(),
        Some(store::UploadPhase::Planning)
    );
    let report = block_on(next.queue().push(vec![], || false)).unwrap();
    assert_eq!(report.mutations_pushed, 1);
    assert_eq!(
        next.state().base.hash,
        Some(digest(&FileDigest::of(saved).sha256))
    );
    assert!(next.state().dirty.is_none());
}

#[test]
fn mismatched_partition_reference_or_vault_never_authorizes_a_retry() {
    let server = Rc::default();
    let first = Client::new(&server);
    server.lose_put.set(true);
    assert!(first.push(0, b"note").is_err());
    let original = first.0.tables.get(&id(2).to_string()).unwrap();
    assert!(!original.state().matches_upload(id(99)));
    for change in ["partition", "reference", "phase"] {
        let mut row = original.clone();
        match change {
            "partition" => row.extra["v3UploadAttempt"]["partition"] = json!(42),
            "reference" => {
                row.pending_v3.as_mut().unwrap().content_ref = Some(ContentRef::Block(id(999)));
                row.local_v3.clone_from(&row.pending_v3);
            }
            _ => row.extra["v3UploadAttempt"]["phase"] = json!("committing"),
        }
        let op = Op::Restore(vec![(row.entry_id.clone(), Some(row.clone()))]);
        assert!(block_on(store::run(&first.0.tables, op)).unwrap());
        assert_eq!(first.push(0, b"note"), Err("Upload attempt changed".into()));
        assert_eq!(first.state(), row.state());
        assert!(server.commit.borrow().is_null());
        assert_eq!(server.puts.get(), 1);
    }
}

#[test]
fn raw_v2_bases_must_pass_through_upgrade_before_planning() {
    let client = legacy::v2_replica();
    let old = client.state();
    assert_eq!(
        client.push(1, b"new"),
        Err("Verify the legacy base before planning".into())
    );
    assert_eq!(client.state(), old);
    assert!(client.0.server.status.borrow().is_null());
}

#[test]
fn interrupted_planning_does_not_block_recovery_of_a_newer_remote_head() {
    let (sender, first) = changes::pair();
    let server = &sender.0.server;
    first.edit(b"my save");
    first.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(block_on(first.queue().push(vec![], || false)).is_err());
    assert_eq!(
        first.state().dirty.unwrap().upload_phase(),
        Some(store::UploadPhase::Planning)
    );
    sender.push(1, b"theirs").unwrap();
    server.page(34, true);
    first.0.tables.faults.fail(Point::EntryStored, 1);
    assert!(block_on(first.queue().pull(None)).is_err());
    assert_eq!(first.state().remote.unwrap().revision, 2);
    assert_eq!(first.state().base.revision, 1);
    let next = stale::restart(&first);
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.received(), b"theirs");
    assert_eq!(next.0.cursor.get(), 34);
    assert!(
        next.writer()
            .files
            .borrow()
            .values()
            .any(|v| v == b"my save")
    );
}

#[test]
fn a_save_in_the_commit_gap_requires_cancellation_and_a_definitive_receipt() {
    for bytes in [b"note".to_vec(), manifests::sample()] {
        for accepted in [false, true] {
            let server = Rc::default();
            let first = Client::new(&server);
            draft(&first, &bytes);
            if accepted {
                server.lose_ack.set(true);
            } else {
                // The commit marker is durable but the socket never saw it.
                first.0.tables.faults.fail(Point::EntryStored, 3);
            }
            assert!(block_on(first.queue().push(vec![], || false)).is_err());
            let original = first.state();
            let pending = original.dirty.as_ref().unwrap();
            assert_eq!(pending.upload_phase(), Some(store::UploadPhase::Committing));
            assert_eq!(!server.commit.borrow().is_null(), accepted);
            let next = stale::restart(&first);
            next.write(b"later save");
            if accepted {
                server.receipt.replace(Some(server.commit.take()));
            } else {
                server.reject_once.set(Some("upload_expired"));
            }
            let result = block_on(next.queue().push(vec![], || false));
            assert!(server.cancelled.get());
            assert!(server.receipt.borrow().is_none());
            assert_eq!(next.received(), b"later save");
            assert!(next.state().editable_v3(crate::VAULT_KEY_VERSION));
            if accepted {
                assert_eq!(result.unwrap().mutations_pushed, 1);
                assert_eq!(next.state().base.revision, 1);
                assert_eq!(
                    next.state().dirty.unwrap().hash,
                    Some(digest(&FileDigest::of(b"later save").sha256))
                );
            } else {
                assert_eq!(next.state().base.revision, 0);
                assert!(next.state().dirty.unwrap().upload_attempt().is_none());
            }
            assert!(next.0.tables.uploads.borrow().is_empty());
        }
    }
}

#[test]
fn late_save_does_not_clear_an_ambiguous_cancellation_or_expired_receipt() {
    let server = Rc::default();
    let first = Client::new(&server);
    draft(&first, b"note");
    first.0.tables.faults.fail(Point::EntryStored, 3);
    assert!(block_on(first.queue().push(vec![], || false)).is_err());
    let original = first.state();
    let next = stale::restart(&first);
    next.write(b"save");
    server.cancel_error.set(true);
    assert_eq!(
        block_on(next.queue().push(vec![], || false))
            .err()
            .as_deref(),
        Some("lost cancellation")
    );
    assert_eq!(next.state(), original);
    assert!(server.commits.borrow().is_empty());
    server.cancel_error.set(false);
    server.status_error.set(Some("upload_expired"));
    server.reject_once.set(Some("invalid_upload"));
    server.commit_ms.set(86_400_000);
    assert!(block_on(next.queue().push(vec![], || false)).is_err());
    assert_eq!(next.state(), original);
    assert_eq!(server.commits.borrow().len(), 1);
    assert_eq!(next.received(), b"save");
}

#[test]
fn successive_saves_during_planning_staging_and_receipt_keep_the_latest_draft() {
    let server = Rc::default();
    let client = Client::new(&server);
    let queue = client.queue();
    let faults = &client.0.tables.faults;

    draft(&client, &manifests::sample());
    faults.pause(Point::UploadScan, 1);
    let mut a = Box::pin(queue.push(vec![], || false));
    assert!(a.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::UploadScan);
    client.edit(b"B");
    faults.resume();
    assert!(block_on(a).is_err());
    assert!(server.commits.borrow().is_empty());

    // Notification delivery can lag behind a disk change. The source
    // verification after sending must still prevent publishing B.
    faults.pause(Point::EntryStored, 2);
    let mut b = Box::pin(queue.push(vec![], || false));
    assert!(b.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::EntryStored);
    assert!(client.state().sending());
    client.write(b"C");
    faults.resume();
    assert_eq!(block_on(b).err().as_deref(), Some("Upload source changed"));
    assert!(server.cancelled.get());
    assert!(server.commits.borrow().is_empty());
    scan::scan(&client);

    faults.pause(Point::ServerCommitted, 1);
    let mut c = Box::pin(queue.push(vec![], || false));
    assert!(c.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::ServerCommitted);
    let operation = client.state().upload_id().unwrap();
    client.write(b"D");
    faults.resume();
    assert_eq!(block_on(c).unwrap().mutations_pushed, 1);
    let acknowledged = client.state();
    assert_eq!(
        acknowledged.base.hash,
        Some(digest(&FileDigest::of(b"C").sha256))
    );
    let latest = acknowledged.dirty.unwrap();
    assert_ne!(latest.mutation_id, operation.to_string());
    assert_eq!(latest.hash, Some(digest(&FileDigest::of(b"D").sha256)));
    assert_eq!(
        block_on(queue.push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(client.received(), b"D");
    assert_eq!(client.state().base.hash, latest.hash);
    assert!(client.state().dirty.is_none());
}
