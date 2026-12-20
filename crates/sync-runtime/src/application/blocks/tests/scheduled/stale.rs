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
