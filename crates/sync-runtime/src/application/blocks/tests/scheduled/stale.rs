use super::{changes::pair, *};

fn push(client: &Client) -> Result<crate::scheduler::PushResult, String> {
    block_on(client.queue().push(vec![], || false))
}

fn drain_pushes(client: &Client) {
    let server = &client.0.server;
    let more = || push(client).unwrap().has_more;
    assert!((0..8).any(|_| !more()), "edits did not settle");
    let committed = server.commits.borrow().len();
    assert!(!more());
    assert_eq!(server.commits.borrow().len(), committed);
}

// These cases require a cancelled scan or a constrained mobile grant.
// Check the upload through an independent reader after the retry.
fn verify_publication(client: &Client, path: &str, expected: &[u8]) {
    drain_pushes(client);
    let server = &client.0.server;
    let fresh = Client::new(server);
    // Start a separate listing for the new reader, independent of any
    // unused lookup responses from the previous session.
    server.pages.borrow_mut().clear();
    server.page(100, true);
    block_on(fresh.queue().pull(None)).unwrap();
    for replica in [client, &fresh] {
        let files = replica.writer().files.borrow();
        assert_eq!(files.len(), 1);
        assert_eq!(files[path], expected);
    }
}

pub(super) fn restart(client: &Client) -> Client {
    let next = Client::new(&client.0.server);
    next.writer().compare_bytes.set(true);
    client.0.tables.reopen_into(&next.0.tables);
    next.writer().files.replace(client.writer().files.take());
    next.0.cursor.set(client.0.cursor.get());
    next.0.markers.replace(client.0.markers.take());
    next.0.next.set(600);
    next
}

#[test]
fn repeated_targeted_echoes_advance_the_accepted_base_only_once() {
    for late in [false, true] {
        let (_, b) = pair();
        let server = &b.0.server;
        b.edit(b"submitted");
        server.lose_ack.set(true);
        server.edit_on_commit.set(late);
        assert!(push(&b).is_err());
        assert!(!server.lose_ack.get());
        let committed = server.commits.borrow().len();
        let next = restart(&b);
        server.edit_on_commit.set(false);
        for _ in 0..2 {
            server.page(34, true);
            block_on(next.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
        }
        assert_eq!(next.state().base.revision, 2);
        assert_eq!(push(&next).unwrap().mutations_pushed, usize::from(late));
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        assert_eq!(server.commits.borrow().len(), committed + usize::from(late));
    }
}

#[test]
fn a_move_after_a_create_echo_uses_revision_one_without_a_second_put() {
    let server = Rc::default();
    let first = Client::new(&server);
    server.lose_ack.set(true);
    assert!(first.push(0, b"submitted").is_err());
    assert!(!server.lose_ack.get());
    let next = restart(&first);
    next.writer().files.borrow_mut().remove(PATH);
    next.write_at("final.md", b"submitted");
    super::scan::scan(&next);
    let original = server.commit.borrow()["entryId"].clone();
    server.page(33, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(push(&next).unwrap().mutations_pushed, 1);
    assert_eq!(server.commit.borrow()["entryId"], original);
    assert_eq!(server.commit.borrow()["baseRevision"], 1);
    assert_eq!(server.puts.get(), 1);
}

#[test]
fn a_reappearing_upload_source_releases_the_deferred_copy_after_ack() {
    let (_, first) = pair();
    let server = &first.0.server;
    first.edit(b"submitted");
    server.lose_ack.set(true);
    assert!(push(&first).is_err());
    let next = restart(&first);
    next.writer().files.borrow_mut().remove(PATH);
    next.write_at("copy.md", b"submitted");
    super::scan::scan(&next);
    assert!(
        block_on(store::local_at(&next.0.tables, "copy.md"))
            .unwrap()
            .is_none()
    );
    next.write(b"submitted");
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.state().base.revision, 2);
    assert!(next.state().dirty.is_none());
    let copy = block_on(store::local_at(&next.0.tables, "copy.md"))
        .unwrap()
        .unwrap();
    assert_ne!(copy.entry_id, next.state().entry_id);
    assert!(next.0.tables.get(&copy.entry_id).unwrap().has_pending());
}

#[test]
fn a_missing_dispatch_does_not_block_unrelated_new_notes() {
    for case in ["unrelated", "duplicate", "expired", "present", "excluded"] {
        let (_, first) = pair();
        first.edit(b"submitted");
        first.0.server.lose_ack.set(true);
        assert!(push(&first).is_err());
        let next = restart(&first);
        if case == "excluded" {
            next.0.excluded.borrow_mut().push(PATH.into());
        } else if case != "present" {
            next.writer().files.borrow_mut().remove(PATH);
        }
        if case == "expired" {
            next.0
                .now
                .set(next.state().dirty.unwrap().created_at as u64 + 86_400_000);
        }
        next.write_at(
            "copy.md",
            if case == "unrelated" {
                b"other"
            } else {
                b"submitted"
            },
        );
        if case == "duplicate" {
            next.write_at("other.md", b"submitted");
        }
        let dispatched = next.state();
        super::scan::scan(&next);
        assert_eq!(next.state(), dispatched);
        let copy = block_on(store::local_at(&next.0.tables, "copy.md"))
            .unwrap()
            .unwrap();
        assert_ne!(copy.entry_id, dispatched.entry_id);
        if case == "duplicate" {
            let other = block_on(store::local_at(&next.0.tables, "other.md"))
                .unwrap()
                .unwrap();
            assert_ne!(copy.entry_id, other.entry_id);
        }
    }
}

#[test]
fn an_incompatible_upload_cannot_delay_a_new_file_with_matching_bytes() {
    for field in ["phase", "partition", "snapshot"] {
        let (_, first) = pair();
        first.edit(b"submitted");
        first.0.server.lose_ack.set(true);
        assert!(push(&first).is_err());
        let next = restart(&first);
        let mut row = next.0.tables.get(&id(2).to_string()).unwrap();
        row.extra["v3UploadAttempt"][field] = json!(42);
        let op = Op::Restore(vec![(row.entry_id.clone(), Some(row.clone()))]);
        assert!(block_on(store::run(&next.0.tables, op)).unwrap());
        next.writer().files.borrow_mut().remove(PATH);
        next.write_at("copy.md", b"submitted");
        super::scan::scan(&next);
        assert_eq!(next.state(), row.state());
        let copy = block_on(store::local_at(&next.0.tables, "copy.md"))
            .unwrap()
            .unwrap();
        assert_ne!(copy.entry_id, row.entry_id);
    }
}

#[test]
fn an_unseen_successor_blocks_a_queued_delete_until_its_marker_clears() {
    let (a, b) = pair();
    let server = &a.0.server;
    b.edit(b"submitted");
    server.lose_ack.set(true);
    assert!(push(&b).is_err());
    let accepted = server.commit.borrow().clone();
    let next = restart(&b);
    next.writer().files.borrow_mut().remove(PATH);
    super::scan::scan(&next);

    server.page(34, true);
    a.writer().compare_bytes.set(true);
    block_on(a.queue().pull(None)).unwrap();
    a.push(2, b"newer edit").unwrap();
    server.receipt.replace(Some(accepted));
    server.page(35, true);
    block_on(next.queue().pull(None)).unwrap();
    assert!(server.receipt.borrow().is_none());
    assert_eq!(next.state().base.revision, 2);
    assert_eq!(next.state().dirty.unwrap().op, Operation::Delete);
    assert_eq!(next.0.markers.borrow()[0].revision, 3);
    assert_eq!(push(&next).unwrap().mutations_pushed, 0);
    server.page(35, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.state().base.revision, 3);
    assert!(next.state().dirty.is_none());
    assert!(next.0.markers.borrow().is_empty());
    assert_eq!(push(&next).unwrap().mutations_pushed, 0);
}

#[test]
fn a_save_outgrowing_the_upload_receipt_budget_gets_one_follow_up_scan() {
    let server = Rc::default();
    let client = Client::with_budget(&server, super::super::pricing::mobile(8 << 20));
    client.0.upload_limit.set(u32::MAX.into());
    client.edit(b"small");
    server.page(0, false);
    server.grow_on_commit.set(Some(4097));
    let result = push(&client).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(result.has_more);
    assert_eq!(client.state().base.revision, 1);
    assert!(client.state().dirty.unwrap().queued_block());
    assert_eq!(client.received(), vec![7; 4097]);
    assert_eq!(push(&client).unwrap().mutations_pushed, 1);
    assert_eq!(push(&client).unwrap().mutations_pushed, 0);
    assert_eq!(client.state().base.revision, 2);
    assert!(client.state().dirty.is_none());
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn a_large_recreation_during_the_first_delete_commit_is_uploaded_as_a_new_file() {
    for size in [None, Some(4097)] {
        let server = Rc::default();
        let client = Client::with_budget(&server, super::super::pricing::mobile(8 << 20));
        client.0.upload_limit.set(u32::MAX.into());
        client.push(0, b"initial").unwrap();
        client.change(None);
        server.grow_on_commit.set(size);
        let scans = std::cell::Cell::new(0);
        let report = block_on(client.queue().push_with_scan(
            vec![],
            || false,
            async || {
                assert_eq!(client.budget().usage().reserved, 0.);
                scans.update(|n| n + 1);
                super::scan::rescan(&client).await
            },
        ))
        .unwrap();
        assert!(client.state().base.deleted);
        assert_eq!(report.files_deleted, 1);
        assert_eq!(scans.get(), usize::from(size.is_some()));
        let local = block_on(store::local_at(&client.0.tables, PATH)).unwrap();
        if let Some(size) = size {
            assert!(report.has_more);
            let local = local.unwrap();
            assert_ne!(local.entry_id, id(2).to_string());
            assert_eq!(
                local.hash,
                Some(digest(&FileDigest::of(&vec![7; size]).sha256))
            );
            server.page(34, false); // The new entry has no server revision yet.
            assert_eq!(push(&client).unwrap().mutations_pushed, 1);
            assert_eq!(server.commit.borrow()["entryId"], local.entry_id);
            assert_eq!(server.commit.borrow()["baseRevision"], 0);
            assert_eq!(client.received(), vec![7; size]);
        } else {
            assert!(local.is_none());
        }
        assert_eq!(push(&client).unwrap().mutations_pushed, 0);
    }
}

#[test]
fn an_authenticated_successor_can_settle_an_expired_dispatch_without_resending() {
    for deleted in [false, true] {
        let (_, client) = pair();
        let server = &client.0.server;
        if deleted {
            client.change(None);
        } else {
            client.edit(b"submitted");
        }
        server.lose_ack.set(true);
        assert_eq!(push(&client).err().as_deref(), Some("lost acknowledgement"));
        let pending = client.state().dirty.unwrap();
        assert!(!pending.queued_block());
        let commits = server.commits.borrow().len();
        let puts = server.puts.get();
        let next = restart(&client);
        next.0.now.set(pending.created_at as u64 + 86_400_000);
        server.page(34, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.state().base.revision, 2);
        assert_eq!(next.state().base.deleted, deleted);
        assert!(next.state().dirty.is_none());
        assert!(next.0.markers.borrow().is_empty());
        assert_eq!(next.0.cursor.get(), 34);
        assert_eq!(next.writer().files.borrow().contains_key(PATH), !deleted);
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        assert_eq!(server.commits.borrow().len(), commits);
        assert_eq!(server.puts.get(), puts);
    }
}

#[test]
fn rejection_never_retries_an_old_base_during_missing_or_stale_listings() {
    let (a, b) = pair();
    let server = &b.0.server;
    server.page(33, true); // A stale snapshot of the original base.
    let old = server.pages.borrow_mut().pop_front().unwrap();
    b.edit(b"edit");
    server.reject_once.set(Some("stale_revision"));
    server.edit_on_commit.set(true);
    let result = push(&b).unwrap();
    assert!(result.should_pull_after_push && result.has_more);
    assert_eq!(result.stale_mutations[0].base_revision, 1);
    assert_eq!(b.received(), b"late edit");
    assert_eq!(b.0.markers.borrow()[0].revision, 2);
    let next = restart(&b);
    server.page(33, false);
    server.page(33, false);
    assert!(block_on(next.queue().pull(None)).is_err());
    server.pages.borrow_mut().push_back(old);
    assert!(block_on(next.queue().pull(Some(vec![id(2).to_string()]))).is_err());
    for _ in 0..2 {
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
    }
    assert_eq!(server.commits.borrow().len(), 2);
    assert_eq!(server.puts.get(), 2);
    server.edit_on_commit.set(false);
    a.push(1, b"remote").unwrap();
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.received(), b"remote");
    assert!(
        next.writer()
            .files
            .borrow()
            .iter()
            .any(|(name, bytes)| name.contains(" (conflict ") && bytes == b"late edit")
    );
    assert!(next.0.markers.borrow().is_empty());
    assert_eq!(push(&next).unwrap().mutations_pushed, 1);
    assert_ne!(server.commit.borrow()["entryId"], json!(id(2)));
}

#[test]
fn a_scan_during_dispatch_keeps_the_upsert_until_rejection_or_refresh() {
    use crate::test_support::faults::Point;
    use futures_util::FutureExt;
    for rejection in [true, false] {
        let (a, b) = pair();
        let server = &b.0.server;
        b.edit(b"submitted");
        b.0.tables.faults.pause(Point::EntryStored, 3);
        {
            let queue = b.queue();
            let mut send = Box::pin(queue.push(vec![], || false));
            assert!(send.as_mut().now_or_never().is_none());
            b.0.tables.faults.assert_paused(Point::EntryStored);
            assert!(b.state().committing());
            b.writer().files.borrow_mut().remove(PATH);
            super::scan::scan(&b);
            assert_eq!(b.state().dirty.unwrap().op, Operation::Upsert);
            if rejection {
                server.reject_once.set(Some("stale_revision"));
                b.0.tables.faults.resume();
                assert!(block_on(send).unwrap().should_pull_after_push);
            }
        }
        a.push(1, b"winning edit").unwrap();
        let commits = server.commits.borrow().len();
        // An explicit rejection can rescan before pulling. A competing
        // head first seen on pull can only rescan after that pass.
        for _ in 0..2 {
            server.page(34, b.0.cursor.get() < 34);
            block_on(b.queue().pull(None)).unwrap();
            assert_eq!(push(&b).unwrap().mutations_pushed, 0);
        }
        assert_eq!(b.0.cursor.get(), 34);
        assert!(b.0.markers.borrow().is_empty());
        assert!(b.state().dirty.is_none());
        assert_eq!(b.state().base.revision, 2);
        assert_eq!(b.received(), b"winning edit");
        assert_eq!(server.commits.borrow().len(), commits);
    }
}

#[test]
fn rejected_rename_applies_the_new_remote_bytes_before_retrying_metadata() {
    let (a, b) = pair();
    let server = &b.0.server;
    let moved = "notes/renamed.md";
    b.change(Some((moved, b"initial")));
    server.reject_once.set(Some("stale_revision"));
    let result = push(&b).unwrap();
    assert!(result.has_more);
    assert_eq!(server.puts.get(), 1);
    assert!(b.state().editable_v3(crate::VAULT_KEY_VERSION));
    a.push(1, b"changed").unwrap();
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.writer().files.borrow()[moved], b"changed");
    assert!(b.0.markers.borrow().is_empty());
    assert_eq!(push(&b).unwrap().mutations_pushed, 1);
    assert_eq!(server.commit.borrow()["baseRevision"], 2);
    assert_eq!(server.puts.get(), 2);
}

#[test]
fn a_winning_rename_reserves_its_destination_across_an_interrupted_refresh() {
    use crate::test_support::faults::Point;
    for rejected in [false, true] {
        let (a, b) = pair();
        let server = &b.0.server;
        b.edit(b"local");
        if rejected {
            server.reject_once.set(Some("stale_revision"));
            assert!(push(&b).unwrap().should_pull_after_push);
            assert_eq!(b.0.markers.borrow()[0].path, PATH);
        } else {
            b.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
            assert!(push(&b).is_err());
            assert!(b.state().sending());
        }
        b.write(b"later save");
        let destination = "new.md";
        a.change(Some((destination, b"remote edit")));
        push(&a).unwrap();
        b.write_at(destination, b"distinct");
        b.0.tables.faults.fail(Point::EntryStored, 1);
        server.page(34, true);
        assert_eq!(
            block_on(b.queue().pull(None)).err().as_deref(),
            Some("injected failure at EntryStored")
        );
        assert_eq!(b.0.markers.borrow()[0].path, destination);
        let next = restart(&b);
        super::scan::scan(&next);
        let local = block_on(store::local_at(&next.0.tables, destination))
            .unwrap()
            .unwrap();
        assert_ne!(local.entry_id, id(2).to_string());
        assert!(next.0.tables.get(&local.entry_id).unwrap().has_pending());
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        assert_eq!(next.writer().files.borrow()[destination], b"distinct");
        assert_eq!(next.received(), b"later save");
    }
}

#[test]
fn pulling_past_a_precommit_transfer_protects_the_head_across_reopen() {
    use crate::test_support::faults::Point;
    for interruption in [Point::BeforeEntryCommit, Point::EntryStored] {
        let (a, b) = pair();
        let server = &a.0.server;
        b.edit(b"upload");
        // Lose the local transition to committing after the final PUT.
        b.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
        assert!(push(&b).is_err());
        let mut expected = b.state();
        assert!(expected.sending());
        a.push(1, b"intermediate").unwrap();
        a.push(2, b"latest").unwrap();
        b.write(b"later save");

        // The sender has no receipt to replay. Both sides of the reopen
        // write must leave a durable marker for the newer head.
        b.0.tables.faults.fail(interruption, 1);
        server.page(35, true);
        assert!(block_on(b.queue().pull(None)).is_err());
        if interruption == Point::EntryStored {
            expected.dirty.as_mut().unwrap().reopen();
        }
        assert_eq!(b.state(), expected);
        assert_eq!(b.0.markers.borrow()[0].revision, 3);
        assert_eq!(b.0.cursor.get(), 33);
        let next = restart(&b);
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        server.page(35, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 35);
        assert!(next.0.markers.borrow().is_empty());
        assert_eq!(server.commits.borrow().len(), 3);
        assert_eq!(next.received(), b"latest");
        assert!(
            next.writer()
                .files
                .borrow()
                .values()
                .any(|bytes| bytes == b"later save")
        );
    }
}

#[test]
fn recovering_an_older_receipt_preserves_the_server_head_and_clears_its_marker() {
    for late in [false, true] {
        let (a, b) = pair();
        let server = &a.0.server;
        b.edit(b"submitted");
        server.lose_ack.set(true);
        server.edit_on_commit.set(late);
        assert!(push(&b).is_err());
        let accepted = server.commit.borrow().clone();
        server.edit_on_commit.set(false);
        server.page(34, true);
        a.writer().compare_bytes.set(true);
        block_on(a.queue().pull(None)).unwrap();
        a.push(2, b"latest").unwrap();
        let head = server.commit.borrow().clone();
        server.receipt.replace(Some(accepted));
        let next = restart(&b);
        server.page(35, true);
        block_on(next.queue().pull(None)).unwrap();
        assert!(server.receipt.borrow().is_none());
        assert_eq!(*server.commit.borrow(), head);
        assert_eq!(server.puts.get(), 3);
        assert_eq!(next.state().base.revision, 3);
        assert!(next.0.markers.borrow().is_empty());
        assert_eq!(push(&next).unwrap().mutations_pushed, usize::from(late));
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
    }
}

#[test]
fn a_second_crash_while_resolving_a_lost_receipt_preserves_an_offline_edit() {
    use crate::test_support::faults::Point;
    for point in [Point::BeforeEntryCommit, Point::EntryStored] {
        let (a, b) = pair();
        let server = &a.0.server;
        b.edit(b"submitted");
        server.lose_ack.set(true);
        assert!(push(&b).is_err());
        let accepted = server.commit.borrow().clone();
        server.page(34, true);
        a.writer().compare_bytes.set(true);
        block_on(a.queue().pull(None)).unwrap();
        a.push(2, b"new remote head").unwrap();
        let head = server.commit.borrow().clone();

        let next = restart(&b);
        next.write(b"offline edit");
        server.receipt.replace(Some(accepted.clone()));
        server.page(35, true);
        next.0.tables.faults.fail(point, 1);
        assert!(block_on(next.queue().pull(None)).is_err());
        assert!(server.receipt.borrow().is_none());
        assert_eq!(next.received(), b"offline edit");
        assert_eq!(next.0.markers.borrow()[0].revision, 3);
        let resumed = restart(&next);
        if point == Point::BeforeEntryCommit {
            assert_eq!(resumed.state().base.revision, 1);
            server.receipt.replace(Some(accepted));
        } else {
            assert_eq!(resumed.state().base.revision, 2);
        }
        server.page(35, true);
        block_on(resumed.queue().pull(None)).unwrap();
        // A targeted re-listing can return the same accepted head.
        server.page(35, true);
        block_on(resumed.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
        assert_eq!(*server.commit.borrow(), head);
        assert!(server.receipt.borrow().is_none());
        assert_eq!(server.puts.get(), 3);
        assert_eq!(resumed.state().base.revision, 3);
        assert_eq!(resumed.0.cursor.get(), 35);
        let files = resumed.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert_eq!(files[PATH], b"new remote head");
        assert_eq!(
            files
                .values()
                .filter(|v| v.as_slice() == b"offline edit")
                .count(),
            1
        );
    }
}

#[test]
fn expired_ambiguous_journal_cannot_replay_or_replace_the_local_file() {
    let (a, b) = pair();
    let server = &a.0.server;
    b.edit(b"submitted");
    server.lose_ack.set(true);
    assert!(push(&b).is_err());
    let pending = b.state();
    server.page(34, true);
    a.writer().compare_bytes.set(true);
    block_on(a.queue().pull(None)).unwrap();
    a.push(2, b"latest").unwrap();
    b.0.now.update(|now| now + 86_400_000);
    server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(push(&b).unwrap().mutations_pushed, 0);
    assert_eq!(b.state(), pending);
    assert_eq!(b.0.markers.borrow()[0].revision, 3);
    assert_eq!(b.received(), b"submitted");
    assert_eq!(server.commits.borrow().len(), 3);
}

#[test]
fn a_rejected_delete_marks_the_revision_before_rescanning_a_new_save() {
    let (a, b) = pair();
    let server = &a.0.server;
    b.change(None);
    server.edit_on_commit.set(true);
    server.reject_once.set(Some("stale_revision"));
    let result = push(&b).unwrap();
    assert!(result.has_more && result.should_pull_after_push);
    assert_eq!(result.stale_mutations[0].base_revision, 1);
    assert_eq!(b.0.markers.borrow()[0].revision, 2);
    assert_eq!(b.received(), b"late edit");
    server.edit_on_commit.set(false);
    a.push(1, b"theirs").unwrap();
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.state().base.revision, 2);
    assert!(b.0.markers.borrow().is_empty());
    assert_eq!(push(&b).unwrap().mutations_pushed, 1);
    assert_ne!(server.commit.borrow()["entryId"], json!(id(2)));
}

#[test]
fn a_crash_after_the_hold_cannot_resend_the_rejected_request() {
    use crate::test_support::faults::Point;
    let (a, b) = pair();
    let server = &a.0.server;
    b.edit(b"edit");
    server.reject_once.set(Some("stale_revision"));
    // Save the scan, dispatch and commit, then fail while reopening.
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 4);
    assert!(push(&b).is_err());
    assert_eq!(b.0.markers.borrow()[0].revision, 2);
    assert!(!b.state().dirty.unwrap().queued_block());
    b.write(b"later save");
    let next = restart(&b);
    assert_eq!(push(&next).unwrap().mutations_pushed, 0);
    assert_eq!(server.commits.borrow().len(), 2);
    a.push(1, b"remote").unwrap();
    server.page(34, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.received(), b"remote");
    assert!(
        next.writer()
            .files
            .borrow()
            .values()
            .any(|bytes| bytes == b"later save")
    );
    assert!(next.0.markers.borrow().is_empty());
}

#[test]
fn dispatched_metadata_replays_exactly_once_after_a_later_save() {
    for deleted in [true, false] {
        let (_, b) = pair();
        let server = &b.0.server;
        let path = if deleted { PATH } else { "notes/renamed.md" };
        b.change((!deleted).then_some((path, b"initial".as_slice())));
        server.lose_ack.set(true);
        assert!(push(&b).is_err());
        assert!(!server.lose_ack.get());
        let accepted = server.commit.borrow().clone();
        server.receipt.replace(Some(accepted.clone()));
        b.write_at(path, b"later save");
        let next = restart(&b);
        drain_pushes(&next);
        assert_eq!(server.commits.borrow().len(), 4);
        assert_eq!(server.puts.get(), 2);
        let follow_up = server.commit.borrow();
        assert_ne!(follow_up["mutationId"], accepted["mutationId"]);
        assert_eq!(follow_up["baseRevision"], if deleted { 0 } else { 2 });
        assert_eq!(follow_up["entryId"] == accepted["entryId"], !deleted);
    }
}

#[test]
fn replay_rescans_large_saves_and_undone_renames_skipped_while_dispatched() {
    for pull_first in [false, true] {
        for (deleted, undo) in [(true, false), (false, false), (false, true)] {
            let (_, b) = pair();
            let server = &b.0.server;
            let to = "notes/new.md";
            b.change((!deleted).then_some((to, b"initial".as_slice())));
            server.lose_ack.set(true);
            assert!(push(&b).is_err());
            if !pull_first {
                server.receipt.replace(Some(server.commit.borrow().clone()));
            }
            let next = Client::with_budget(server, super::super::pricing::mobile(64 << 20));
            next.0.next.set(600);
            next.0.upload_limit.set(u32::MAX.into());
            b.0.tables.reopen_into(&next.0.tables);
            next.0.cursor.set(b.0.cursor.get());
            let path = if deleted || undo { PATH } else { to };
            let save = vec![b'a'; 8192];
            next.write_at(path, &save);
            super::scan::scan(&next);
            if pull_first {
                server.page(34, true);
                block_on(next.queue().pull(None)).unwrap();
            }
            // A recreated name may require looking up the new entry's base.
            server.page(34, false);
            verify_publication(&next, path, &save);
        }
    }
}

#[test]
fn a_failed_follow_up_scan_is_retried_after_reconnecting() {
    let (_, b) = pair();
    let server = &b.0.server;
    b.change(None);
    server.lose_ack.set(true);
    assert!(push(&b).is_err());
    server.receipt.replace(Some(server.commit.borrow().clone()));
    let next = restart(&b);
    next.write_at(PATH, b"recreated while offline");
    let cancelled = std::cell::Cell::new(false);
    let result = block_on(next.queue().push_with_scan(
        vec![],
        || false,
        async || {
            cancelled.set(true);
            Err("scan cancelled".into())
        },
    ));
    assert!(result.is_err() && cancelled.get());
    verify_publication(&next, PATH, b"recreated while offline");
}

#[test]
fn dispatched_metadata_cannot_retry_a_changed_file_after_receipt_expiry() {
    let (_, b) = pair();
    let server = &b.0.server;
    b.change(None);
    server.lose_ack.set(true);
    assert!(push(&b).is_err());
    let journal = b.state();
    b.write(b"new file");
    b.0.now.update(|n| n + 86_400_000);
    assert_eq!(push(&b).unwrap().mutations_pushed, 0);
    assert_eq!(server.commits.borrow().len(), 2);
    assert_eq!(b.state(), journal);
    assert_eq!(b.received(), b"new file");
}

#[test]
fn receipt_expiry_during_replay_keeps_the_original_rename_ambiguous() {
    for during in [false, true] {
        let (a, b) = pair();
        let server = &a.0.server;
        let to = "notes/new.md";
        b.change(Some((to, b"initial")));
        server.lose_ack.set(true);
        assert!(push(&b).is_err());
        let journal = b.state();
        server.page(34, true);
        block_on(a.queue().pull(None)).unwrap();
        a.change(Some((to, b"new head")));
        assert_eq!(push(&a).unwrap().mutations_pushed, 1);
        b.0.now.update(|now| now + 86_400_000 - u64::from(during));
        if during {
            server.commit_ms.set(1);
            server.reject_once.set(Some("stale_revision"));
        } else {
            assert_eq!(push(&b).unwrap().mutations_pushed, 0);
        }
        server.page(35, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.state(), journal);
        assert_eq!(b.0.markers.borrow()[0].revision, 3);
        assert_eq!(push(&b).unwrap().mutations_pushed, 0);
        assert_eq!(server.commits.borrow().len(), 3 + usize::from(during));
        assert_eq!(b.writer().files.borrow()[to], b"initial");
    }
}
