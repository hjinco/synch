use super::*;
use futures_util::FutureExt;
use manifest::Reader;
use sync_content::v3::{MAX_BLOCK, MAX_FILE, MIN_BLOCK, OVERHEAD};
use sync_resources::memory::{ResourceLimits, ResourceProfile};

pub(super) fn mobile(cap: u64) -> ByteBudget<Vec<u8>, String> {
    ByteBudget::adaptive(
        ResourceProfile::ObsidianMobile,
        None,
        ResourceLimits {
            bytes: cap,
            // Force contention even with a single attachment and one note.
            max_blocks: 1,
            lookahead: 2,
            disk_reads: 1,
            cpu_jobs: 1,
            http_requests: 2,
            ..Default::default()
        },
        Default::default(),
        str::to_owned,
    )
    .unwrap()
}

#[test]
fn only_markdown_notes_get_note_upload_priority() {
    assert!(matches!(upload_purpose("Folder/Note.MD"), Purpose::Note));
    for path in ["file.bin", "note.txt", "board.canvas", "Folder/.md"] {
        assert!(matches!(upload_purpose(path), Purpose::Other), "{path}");
    }
}

#[test]
fn cli_metadata_keeps_small_note_admission() {
    let budget = ByteBudget::adaptive(
        ResourceProfile::Cli,
        None,
        ResourceLimits {
            bytes: 32 << 20,
            ..Default::default()
        },
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = Client::with_budget(&Rc::default(), budget);
    let blocks = client.blocks();
    let upload = blocks.upload_cost(PATH, 4096).unwrap();
    assert_eq!(blocks.verification_cost(PATH, 4096), Some(upload));
}

#[test]
fn moves_keep_the_original_verification_limit_for_both_readers() {
    let client = Client::new(&Rc::default());
    let blocks = client.blocks();
    for (limit, bytes) in [(u64::MAX, SLOT), (4096, 8192)] {
        client.0.upload_limit.set(limit);
        let cost = blocks.move_cost(4096).unwrap();
        assert_eq!(cost.bytes, bytes);
        assert_eq!(cost.verification_limit, 4096);
    }
    assert!(blocks.move_cost(4097).is_none());
}

#[test]
fn fresh_notes_reserve_every_payload_copy_without_the_manifest_index() {
    let client = Client::with_budget(&Rc::default(), mobile(64 << 20));
    client.0.upload_limit.set(u32::MAX.into());
    let blocks = client.blocks();
    for n in [0, 4096, 128 << 10, MIN_BLOCK as u64] {
        let fresh = blocks.attempt_cost(PATH, n, true).unwrap();
        let prior = blocks.upload_cost(PATH, n).unwrap();
        assert!(fresh.bytes < prior.bytes);
        assert!(fresh.bytes >= 2 * n + 4 * (n + OVERHEAD as u64));
        assert!(fresh.bytes >= 2 * fresh.verification_limit);
        assert_eq!(fresh.verification_limit, prior.verification_limit);
        assert_eq!(
            blocks.attempt_cost("a.bin", n, true),
            blocks.upload_cost("a.bin", n)
        );
    }
    let legacy = Client::new(&Rc::default());
    assert_eq!(
        legacy.blocks().attempt_cost(PATH, 4096, true),
        legacy.blocks().upload_cost(PATH, 4096),
    );
}

#[test]
fn mobile_notes_finish_while_bulk_is_full() {
    for length in [0, 4096] {
        let server = Rc::<Server>::default();
        let budget = mobile(64 << 20);
        budget.enable_metrics();
        let client = Client::with_budget(&server, budget.clone());
        client.0.upload_limit.set(u32::MAX.into());
        let bytes = vec![7; length];
        let cost = client
            .blocks()
            .attempt_cost(PATH, length as u64, true)
            .unwrap()
            .bytes;
        assert!(cost <= 8 << 20);
        assert!(cost >= (2 * length + 4 * (length + OVERHEAD)) as u64);
        let bulk = block_on(budget.request_bulk(56 << 20)).unwrap();
        let blocks = client.blocks();
        let mut attachment = Box::pin(blocks.push(id(3), "a.bin", 0, FileDigest::of(&bytes)));
        assert!(attachment.as_mut().now_or_never().is_none());
        assert_eq!(client.0.snapshot_reads.get(), 0);
        client.write(&bytes);
        assert_eq!(
            blocks
                .push(id(2), PATH, 0, FileDigest::of(&bytes))
                .now_or_never(),
            Some(Ok(33))
        );
        assert_eq!(server.body.borrow().len(), length + OVERHEAD);
        assert_eq!(client.0.snapshot_reads.get(), 3);
        assert_eq!(client.0.digest_limit.get(), 4096);
        assert_eq!(
            budget.metrics().unwrap().peak_charged,
            ((56 << 20) + cost) as f64
        );
        drop(attachment);
        drop(bulk);
        assert_eq!(budget.usage().reserved, 0.);
        assert_eq!(budget.usage().retained, 0.);
        assert_eq!(budget.pending(), 0);
    }
}

#[test]
fn snapshots_can_run_alone_even_with_an_entirely_protected_budget() {
    let budget = mobile(8 << 20);
    let client = Client::with_budget(&Rc::default(), budget.clone());
    client.0.upload_limit.set(u32::MAX.into());
    for (path, length, fits) in [
        ("A.MD", 4096, true),
        ("a.bin", 4096, true),
        (PATH, MIN_BLOCK as u64, true),
        (PATH, u32::MAX as u64 + 1, false),
    ] {
        assert_eq!(snapshot_fits(&budget, upload_purpose(path), length), fits);
        assert_eq!(client.blocks().upload_cost(path, length).is_some(), fits);
    }
    assert_eq!(client.push(0, b"note"), Ok(33));
    assert_eq!(budget.usage().reserved, 0.);
}

#[test]
fn windows_stop_growing_but_snapshot_copies_do_not() {
    let snapshot = Reader::Snapshot {
        limit: u32::MAX.into(),
    };
    for length in [
        4096,
        MIN_BLOCK - 1,
        MIN_BLOCK,
        MIN_BLOCK + 1,
        MAX_BLOCK - 1,
        MAX_BLOCK,
        MAX_BLOCK + 1,
    ] {
        let n = length as u64;
        let stream = Reader::Ranges.reservation(n, true).unwrap();
        assert_eq!(Reader::Sequential.reservation(n, true), Some(stream));
        assert_eq!(snapshot.reservation(n, true), Some(stream + 2 * n));
        assert_eq!(stream == SLOT, length >= MAX_BLOCK);
        assert_eq!(snapshot.reservation(n, false), Some(SLOT + 2 * n));
    }
    assert_eq!(Reader::Ranges.reservation(MAX_FILE, true), Some(SLOT));
    assert_eq!(snapshot.reservation(MAX_FILE, true), None);
    let budget = mobile(64 << 20);
    assert!(snapshot_fits(&budget, Purpose::Other, 10 << 20));
    assert!(snapshot_fits(&budget, Purpose::Other, (10 << 20) + 1));
    let strict = ByteBudget::<Vec<u8>, String>::bounded(56 << 20, str::to_owned).unwrap();
    assert!(!snapshot_fits(&strict, Purpose::Other, (10 << 20) + 1));
}

#[test]
fn a_small_save_during_commit_is_queued_inside_the_grant() {
    let server = Rc::<Server>::default();
    let client = Client::with_budget(&server, mobile(8 << 20));
    client.0.upload_limit.set(u32::MAX.into());
    server.edit_on_commit.set(true);
    assert_eq!(client.push(0, b"a"), Ok(33));
    assert_eq!(client.received(), b"late edit");
    assert!(client.state().dirty.unwrap().queued_block());
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn small_direct_install_uses_the_peak_instead_of_a_full_block_slot() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let budget = mobile(64 << 20);
    let receiver = Client::with_budget(&server, budget.clone());
    receiver.0.upload_limit.set(u32::MAX.into());
    receiver.writer().compare_bytes.set(true);
    sender.push(0, b"longer previous note").unwrap();
    block_on(receiver.blocks().install(&server.remote())).unwrap();
    budget.enable_metrics();
    sender.push(1, b"edit").unwrap();
    block_on(receiver.blocks().install(&server.remote())).unwrap();
    assert_eq!(receiver.received(), b"edit");
    assert_eq!(
        budget.metrics().unwrap().peak_charged,
        ((4 << 20) + 4 * b"edit".len()) as f64
    );
    assert_eq!(budget.usage().reserved, 0.);
}

#[test]
fn a_note_can_replace_a_manifest_while_bulk_is_full() {
    let server = Rc::default();
    let budget = mobile(64 << 20);
    let client = Client::with_budget(&server, budget.clone());
    client.0.upload_limit.set(u32::MAX.into());
    assert_eq!(client.push(0, &manifests::sample()), Ok(33));
    assert!(matches!(
        server.remote().content_ref,
        ContentRef::Manifest(_)
    ));
    let bulk = block_on(budget.request_bulk(56 << 20)).unwrap();
    let bytes = vec![7; 4096];
    client.write(&bytes);
    assert_eq!(
        client
            .blocks()
            .push(id(2), PATH, 1, FileDigest::of(&bytes))
            .now_or_never(),
        Some(Ok(33))
    );
    assert!(matches!(server.remote().content_ref, ContentRef::Block(_)));
    assert_eq!(client.state().base.revision, 2);
    drop(bulk);
    assert_eq!(budget.usage().reserved, 0.);
}
