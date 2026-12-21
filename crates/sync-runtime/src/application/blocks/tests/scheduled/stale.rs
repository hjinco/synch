use super::{changes::pair, *};

fn push(client: &Client) -> Result<crate::scheduler::PushResult, String> {
    block_on(client.queue().push(vec![], || false))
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
fn lost_acknowledgement_recovers_the_accepted_base_once_after_restart() {
    for late in [false, true] {
        let (_, b) = pair();
        let server = &b.0.server;
        b.edit(b"submitted");
        server.lose_ack.set(true);
        server.edit_on_commit.set(late);
        assert_eq!(push(&b).err().as_deref(), Some("lost acknowledgement"));
        let pending = b.state().dirty.unwrap();
        assert!(!pending.queued_block());
        assert_eq!(server.commit.borrow()["mutationId"], pending.mutation_id);
        assert!(b.0.markers.borrow().is_empty());
        let next = restart(&b);
        server.edit_on_commit.set(false);
        for _ in 0..2 {
            server.page(34, true);
            block_on(next.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
            assert_eq!(next.0.cursor.get(), 33);
            assert_eq!(next.state().base.revision, 2);
            assert_eq!(next.state().dirty.is_some(), late);
        }
        assert_eq!(server.commits.borrow().len(), 2);
        if late {
            let follow_up = next.state().dirty.unwrap();
            assert!(follow_up.queued_block());
            assert_eq!(follow_up.base_revision, 2);
            assert_ne!(follow_up.mutation_id, pending.mutation_id);
            assert_eq!(next.received(), b"late edit");
        }
        assert_eq!(push(&next).unwrap().mutations_pushed, usize::from(late));
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        assert_eq!(server.commits.borrow().len(), 2 + usize::from(late));
        assert_eq!(server.puts.get(), 2 + u32::from(late));
        assert!(next.state().dirty.is_none());
    }
}

#[test]
fn a_commit_echo_reconciles_a_removal_or_second_move_under_the_original_id() {
    let intermediate = "intermediate.md";
    let to = "notes/moved.md";
    for (from, bytes) in [(PATH, b"submitted".as_slice()), (intermediate, b"initial")] {
        for moved in [false, true] {
            let (_, b) = pair();
            let server = &b.0.server;
            b.change(Some((from, bytes)));
            server.lose_ack.set(true);
            assert_eq!(push(&b).err().as_deref(), Some("lost acknowledgement"));
            let next = restart(&b);
            next.writer().files.borrow_mut().remove(from);
            if moved {
                next.write_at(to, bytes);
            }
            let dispatched = next.state();
            assert!(!dispatched.dirty.as_ref().unwrap().queued_block());
            super::scan::scan(&next);
            assert_eq!(next.state(), dispatched);
            assert!(
                block_on(store::local_at(&next.0.tables, to))
                    .unwrap()
                    .is_none()
            );
            server.page(34, true);
            block_on(next.queue().pull(None)).unwrap();
            let state = next.state();
            assert_eq!(state.base.revision, 2);
            let pending = state.dirty.expect("missed change after commit echo");
            assert_eq!(pending.base_revision, 2);
            assert!(pending.queued_block());
            assert!(!next.writer().files.borrow().contains_key(from));
            if moved {
                assert_eq!(pending.op, Operation::Upsert);
                assert_eq!(next.writer().files.borrow()[to], bytes);
                let local = block_on(store::local_at(&next.0.tables, to))
                    .unwrap()
                    .unwrap();
                assert_eq!(local.entry_id, dispatched.entry_id);
            } else {
                assert_eq!(pending.op, Operation::Delete);
            }
            assert_eq!(server.commits.borrow().len(), 2);
            let puts = server.puts.get();
            assert_eq!(push(&next).unwrap().mutations_pushed, 1);
            assert_eq!(server.puts.get(), puts);
            assert_eq!(next.state().base.revision, 3);
            assert_eq!(next.state().base.deleted, !moved);
            if moved {
                assert_eq!(next.state().base.path.as_deref(), Some(to));
            }
        }
    }
}

#[test]
fn an_unacknowledged_create_keeps_its_first_server_revision_after_a_move() {
    let server = Rc::default();
    let first = Client::new(&server);
    server.lose_ack.set(true);
    assert_eq!(
        first.push(0, b"submitted").err().as_deref(),
        Some("lost acknowledgement")
    );
    let next = restart(&first);
    next.writer().files.borrow_mut().remove(PATH);
    next.write_at("final.md", b"submitted");
    super::scan::scan(&next);
    assert!(
        block_on(store::local_at(&next.0.tables, "final.md"))
            .unwrap()
            .is_none()
    );
    server.page(33, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.state().base.revision, 1);
    assert_eq!(
        next.state().local.unwrap().path.as_deref(),
        Some("final.md")
    );
    assert_eq!(push(&next).unwrap().mutations_pushed, 1);
    assert_eq!(next.state().base.path.as_deref(), Some("final.md"));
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
fn a_removal_during_a_lost_upload_cannot_delete_an_unseen_successor() {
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
    assert_eq!(next.received(), b"newer edit");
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
fn a_removal_during_a_rejected_upload_cannot_stall_or_delete_the_winning_edit() {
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
fn a_newer_head_recovers_the_lost_receipt_before_resolving_any_further_save() {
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
        assert_eq!(next.received(), b"latest");
        assert_eq!(next.writer().files.borrow().len(), if late { 2 } else { 1 });
        assert!(next.0.markers.borrow().is_empty());
        if late {
            assert!(
                next.writer()
                    .files
                    .borrow()
                    .values()
                    .any(|bytes| bytes == b"late edit")
            );
        }
        assert_eq!(push(&next).unwrap().mutations_pushed, usize::from(late));
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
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
fn a_recreated_file_survives_a_rejected_delete() {
    let (a, b) = pair();
    let server = &a.0.server;
    b.change(None);
    server.edit_on_commit.set(true);
    server.reject_once.set(Some("stale_revision"));
    assert!(push(&b).unwrap().has_more);
    assert_eq!(b.received(), b"late edit");
    server.edit_on_commit.set(false);
    a.push(1, b"theirs").unwrap();
    server.page(34, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.received(), b"theirs");
    assert!(
        b.writer()
            .files
            .borrow()
            .values()
            .any(|bytes| bytes == b"late edit")
    );
    assert_eq!(push(&b).unwrap().mutations_pushed, 1);
    assert!(b.0.markers.borrow().is_empty());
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
        assert_eq!(push(&b).err().as_deref(), Some("lost acknowledgement"));
        let accepted = server.commit.borrow().clone();
        let original = b.state().dirty.unwrap();
        assert!(!original.queued_block());
        server.receipt.replace(Some(accepted));
        b.write_at(path, b"later save");
        let next = restart(&b);
        push(&next).unwrap();
        assert!(server.receipt.borrow().is_none());
        assert_eq!(next.state().base.revision, 2);
        assert_eq!(next.state().base.deleted, deleted);
        assert_eq!(next.writer().files.borrow()[path], b"later save");
        for _ in 0..2 {
            push(&next).unwrap();
        }
        assert_eq!(server.commits.borrow().len(), 4);
        assert_eq!(server.puts.get(), 2);
        let follow_up = server.commit.borrow();
        assert_ne!(follow_up["mutationId"], original.mutation_id);
        assert_eq!(follow_up["baseRevision"], if deleted { 0 } else { 2 });
        assert_eq!(follow_up["entryId"] == original.entry_id, !deleted);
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
            server.receipt.replace(Some(server.commit.borrow().clone()));
            let next = Client::with_budget(server, super::super::pricing::mobile(64 << 20));
            next.0.next.set(600);
            next.0.upload_limit.set(u32::MAX.into());
            b.0.tables.reopen_into(&next.0.tables);
            next.0.cursor.set(b.0.cursor.get());
            let path = if deleted || undo { PATH } else { to };
            let save = vec![b'a'; 8192];
            next.write_at(path, &save);
            super::scan::scan(&next);
            assert!(!next.state().dirty.unwrap().queued_block());
            if pull_first {
                server.page(34, true);
                block_on(next.queue().pull(None)).unwrap();
                assert_eq!(next.0.cursor.get(), 34);
            } else {
                assert!(push(&next).unwrap().has_more);
                assert!(server.receipt.borrow().is_none());
            }
            assert_eq!(next.writer().files.borrow()[path], save);
            let local = block_on(store::local_at(&next.0.tables, path))
                .unwrap()
                .unwrap();
            assert_eq!(local.hash, Some(digest(&FileDigest::of(&save).sha256)));
            let updated = next.0.tables.get(&local.entry_id).unwrap();
            assert!(updated.has_pending());
            assert_eq!(updated.pending_op, Some(Operation::Upsert));
            if undo {
                assert!(
                    block_on(store::local_at(&next.0.tables, to))
                        .unwrap()
                        .is_none()
                );
            }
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
    let result = block_on(next.queue().push_with_scan(
        vec![],
        || false,
        async || Err("scan cancelled".into()),
    ));
    assert_eq!(result.err().as_deref(), Some("scan cancelled"));
    assert!(next.state().dirty.is_none());
    let count = std::cell::Cell::new(0);
    for _ in 0..2 {
        block_on(next.queue().push_with_scan(
            vec![],
            || false,
            async || {
                count.update(|n| n + 1);
                super::scan::rescan(&next).await
            },
        ))
        .unwrap();
    }
    assert_eq!(count.get(), 1);
    assert_eq!(server.commits.borrow().len(), 3);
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
