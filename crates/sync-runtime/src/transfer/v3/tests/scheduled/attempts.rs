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
fn fresh_uploads_keep_the_observed_stat_without_live_digest_checks() {
    for limit in [u64::MAX, u64::from(u32::MAX)] {
        for bytes in [b"note".to_vec(), manifests::sample()] {
            let server = Rc::default();
            let client = Client::new(&server);
            client.0.upload_limit.set(limit);
            draft(&client, b"initial");
            client.edit(&bytes);
            let report = block_on(client.queue().push(vec![], || false)).unwrap();
            assert_eq!(report.mutations_pushed, 1);
            assert_eq!(client.0.snapshot_reads.get(), 1);
            let state = client.state();
            assert!(state.dirty.is_none());
            let local = state.local.unwrap();
            assert_eq!(local.local_mtime, Some(34.));
            assert_eq!(local.local_size, Some(bytes.len() as f64));
            assert_eq!(client.received(), bytes);
        }
    }
}

#[test]
fn failed_uploads_keep_only_the_draft_and_retry_with_fresh_ids() {
    for bytes in [b"note".to_vec(), manifests::sample()] {
        let server = Rc::default();
        let client = Client::new(&server);
        draft(&client, &bytes);
        let queued = client.state();
        if bytes.len() > sync_content::v3::MIN_BLOCK {
            server.manifest.lose_declaration.set(true);
        } else {
            server.lose_put.set(true);
        }
        assert!(block_on(client.queue().push(vec![], || false)).is_err());
        assert_eq!(client.state(), queued);
        server.lose_put.set(false);
        let first = server.status.borrow()["transferId"].clone();
        assert_eq!(
            block_on(client.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_ne!(server.status.borrow()["transferId"], first);
        assert!(client.state().dirty.is_none());
        assert_eq!(client.received(), bytes);
    }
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
    let result =
        block_on(
            client
                .blocks()
                .push_checked(id(2), PATH, FileDigest::of(b"note"), &old, false),
        );
    assert!(result.is_err());
    assert_eq!(client.0.snapshot_reads.get(), 0);
    assert_eq!(client.state(), current);
    assert!(server.requests.borrow().is_empty());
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
    let lock = block_on(client.blocks().coordinator.acquire(&Resources {
        entries: vec![id(2).to_string()],
        paths: vec![PATH.into()],
    }));
    client.edit(b"replacement");
    drop(lock);
    let updated = client.state();
    client.0.tables.faults.resume();
    assert_eq!(block_on(push).unwrap().mutations_pushed, 0);
    assert!(server.status.borrow().is_null());
    assert_eq!(client.state().dirty, updated.dirty);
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

    // The watcher invalidates B immediately, even if reading C has to
    // wait until the current attempt releases the path lock.
    server.pause_note.arm();
    let mut b = Box::pin(queue.push(vec![], || false));
    assert!(b.as_mut().now_or_never().is_none());
    assert!(server.pause_note.waiting.get());
    assert!(client.state().dirty.unwrap().queued_block());
    client.write(b"C");
    client.blocks().coordinator.invalidate_upload(PATH);
    server.pause_note.resume();
    assert_eq!(block_on(b).err().as_deref(), Some("Upload source changed"));
    assert!(server.cancelled.get());
    assert!(server.commits.borrow().is_empty());
    client.edit(b"C");

    faults.pause(Point::ServerCommitted, 1);
    let mut c = Box::pin(queue.push(vec![], || false));
    assert!(c.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::ServerCommitted);
    let operation = client.state().dirty.unwrap().mutation_id;
    client.write(b"D");
    client.blocks().coordinator.invalidate_upload(PATH);
    faults.resume();
    assert_eq!(block_on(c).unwrap().mutations_pushed, 1);
    let acknowledged = client.state();
    assert_eq!(
        acknowledged.base.hash,
        Some(digest(&FileDigest::of(b"C").sha256))
    );
    let latest = acknowledged.dirty.unwrap();
    assert_ne!(latest.mutation_id, operation);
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
