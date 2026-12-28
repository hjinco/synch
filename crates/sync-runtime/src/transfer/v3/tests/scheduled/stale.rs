use super::{changes::pair, *};
use sync_trace::evidence::{
    Detail,
    push::{self as log, Push as Step},
};

fn upload_steps(recorder: &sync_trace::Recorder) -> Vec<Step> {
    crate::analysis::evidence(&recorder.snapshot())
        .filter_map(|(_, e)| match e.detail {
            Detail::Push(event) => Some(event),
            _ => None,
        })
        .collect()
}

fn push(client: &Client) -> Result<crate::driver::PushResult, String> {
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

fn interrupted_commit() -> Client {
    let server = Rc::default();
    let client = Client::new(&server);
    client.edit(b"submitted");
    server.page(0, false);
    server.lose_ack.set(true);
    assert!(push(&client).is_err());
    assert!(client.state().dirty.unwrap().upload_commit());
    assert_eq!(server.puts.get(), 1);
    restart(&client)
}

#[test]
fn upload_replay_keeps_the_exact_request_and_rebases_a_later_save() {
    let first = Rc::default();
    let mut before = Client::new(&first);
    let original_trace = before.start_trace();
    before.edit(b"submitted");
    first.page(0, false);
    first.lose_ack.set(true);
    assert!(push(&before).is_err());
    assert_eq!(first.puts.get(), 1);
    let mut client = restart(&before);
    let recovered_trace = client.start_trace();
    let server = &client.0.server;
    let original = server.commit.borrow().clone();
    let journal = client.state();
    client.write(b"later save");
    server.page(0, false);
    server.lose_ack.set(true);
    assert!(push(&client).is_err());
    assert_eq!(*server.commit.borrow(), original);
    assert_eq!(client.state(), journal);
    assert_eq!(client.0.cursor.get(), 0);

    // The commit won the race after the targeted listing. The mock checks
    // every field against the original request before returning its receipt.
    server.page(0, false);
    server.receipt.replace(Some(original.clone()));
    assert_eq!(push(&client).unwrap().mutations_pushed, 1);
    assert!(server.receipt.borrow().is_none());
    assert_eq!(server.puts.get(), 1);
    assert_eq!(client.state().base.revision, 1);
    assert!(client.state().dirty.unwrap().queued_block());
    assert_eq!(client.received(), b"later save");
    assert_eq!(push(&client).unwrap().mutations_pushed, 1);
    let next = server.commit.borrow();
    assert_eq!(next["baseRevision"], 1);
    assert_ne!(next["mutationId"], original["mutationId"]);
    assert_eq!(next["entryId"], original["entryId"]);
    assert_eq!(client.received(), b"later save");
    assert!(client.state().dirty.is_none());
    assert_eq!(server.puts.get(), 2);
    drop(next);
    check_export(original_trace, recovered_trace);
}

fn check_export(original: sync_trace::Recorder, recovered: sync_trace::Recorder) {
    use sync_trace::archive::{self, Archive};
    let mut archive = Archive::default();
    for (session, recorder) in [(1, original), (2, recovered)] {
        let mut segment = crate::test_support::trace_segment(recorder.finish(), session);
        segment.closed = session == 2;
        archive.append(&segment.encode().unwrap(), true).unwrap();
    }
    let bytes = archive.finish().unwrap();
    for forbidden in [PATH, "later save", &id(2).to_string()] {
        assert!(
            !bytes
                .windows(forbidden.len())
                .any(|w| w == forbidden.as_bytes())
        );
    }
    let mut count = 0;
    archive::visit(&bytes, |s, _| {
        count += 1;
        let safety = sync_trace::fixture::audit([&s]);
        assert!(!safety.violated(), "{safety:?}");
        if s.closed {
            assert_eq!(
                safety.0[&sync_trace::safety::Check::StaleResult].checked,
                1,
                "{safety:?}"
            );
        }
        let report = crate::analysis::analyze(&s, 0, true);
        assert_eq!(report.cross_session_identity, "unproven");
        assert_eq!(report.upload_events.no_reply, 1);
        assert_eq!(
            report.upload_events.later_edit_queued,
            usize::from(s.closed)
        );
        assert_eq!(report.upload_events.accepted, if s.closed { 2 } else { 0 });
        assert_eq!(report.workers.status, "matched", "{report:?}");
        assert_eq!(report.upload.status, "matched", "{report:?}");
        let events = crate::analysis::evidence(&s.trace)
            .filter_map(|(_, e)| match e.detail {
                Detail::Push(event) => Some((event, e)),
                _ => None,
            })
            .collect::<Vec<_>>();
        let submissions: Vec<_> = events
            .iter()
            .filter_map(|(event, e)| matches!(event, Step::Dispatch { .. }).then_some(e.submission))
            .collect();
        assert!(submissions.iter().all(Option::is_some));
        let seen = |step| events.iter().any(|(event, _)| *event == step);
        assert!(seen(Step::Response(log::Reply::Unobserved)));
        if !s.closed {
            assert_eq!(submissions.len(), 1);
            assert!(seen(Step::Journal(log::Journal::Committed)));
            assert!(!seen(Step::Response(log::Reply::Accepted)));
            assert!(
                !events
                    .iter()
                    .any(|(event, _)| matches!(event, Step::Acknowledged(_)))
            );
        } else {
            assert_eq!(submissions.len(), 3);
            assert_eq!(submissions[0], submissions[1]);
            assert_ne!(submissions[1], submissions[2]);
            assert!(seen(Step::Plan {
                worker: sync_trace::Worker::ResolveUpload,
                image: log::Image::Verified,
                result: log::Plan::ReplayUpload
            }));
            assert!(seen(Step::RequestChecked { same: true }));
            assert!(seen(Step::Response(log::Reply::Accepted)));
            assert!(seen(Step::FollowUp {
                deleted: false,
                same_content: false,
                result: log::FollowUp::Edit
            }));
            assert!(seen(Step::Acknowledged(log::Preserved::Edited)));
            let edit = events
                .iter()
                .find(|(event, _)| matches!(event, Step::NextEdit))
                .unwrap()
                .1;
            assert!(edit.edit.is_some());
            assert!(events.iter().any(|(event, e)| matches!(
                event,
                Step::Journal(log::Journal::Committed)
            ) && e.edit == edit.edit
                && e.submission == submissions[2]));
        }
    })
    .unwrap();
    assert_eq!(count, 2);
}

#[test]
fn unusable_upload_proof_requeues_the_edit_without_accepting_it() {
    for code in ["upload_expired", "invalid_upload"] {
        let mut client = interrupted_commit();
        let trace = client.start_trace();
        let server = &client.0.server;
        let original = server.commit.borrow().clone();
        server.page(0, false);
        server.reject_once.set(Some(code));
        assert_eq!(push(&client).unwrap().mutations_pushed, 0);
        assert!(server.reject_once.get().is_none());
        assert!(client.state().dirty.unwrap().queued_block());
        assert_eq!(client.0.cursor.get(), 0);
        assert_eq!(server.puts.get(), 1);
        assert_eq!(push(&client).unwrap().mutations_pushed, 1);
        assert_eq!(server.puts.get(), 2);
        assert_ne!(server.commit.borrow()["mutationId"], original["mutationId"]);
        let snapshot = trace.snapshot();
        let (seq, reopened) = crate::analysis::evidence(&snapshot)
            .find(|(_, e)| matches!(e.detail, Detail::Push(Step::Reopened { submitted: true })))
            .unwrap();
        assert!(reopened.edit.is_some() && reopened.submission.is_some());
        assert!(crate::analysis::evidence(&snapshot).any(|(i, e)| i > seq
            && e.edit == reopened.edit
            && matches!(
                e.detail,
                Detail::Push(Step::Selection {
                    result: log::Selection::Selected,
                    ..
                })
            )));
    }
}

#[test]
fn unsealed_commit_releases_the_reservation_before_one_fresh_upload() {
    let client = interrupted_commit();
    let server = &client.0.server;
    let journal = client.state();
    server.page(0, false);
    server.reject_once.set(Some("upload_not_sealed"));
    server.cancel_error.set(true);
    assert_eq!(push(&client).err().as_deref(), Some("lost cancellation"));
    assert_eq!(client.state(), journal);
    assert_eq!(server.puts.get(), 1);

    server.cancel_error.set(false);
    server.page(0, false);
    server.reject_once.set(Some("upload_not_sealed"));
    assert_eq!(push(&client).unwrap().mutations_pushed, 0);
    assert!(server.cancelled.take());
    assert!(client.state().dirty.unwrap().queued_block());
    assert_eq!(server.puts.get(), 1);
    assert_eq!(push(&client).unwrap().mutations_pushed, 1);
    assert_eq!(client.state().base.revision, 1);
    assert_eq!(server.puts.get(), 2);
    assert_eq!(client.received(), b"submitted");
}

#[test]
fn a_repeated_invalid_transfer_stops_instead_of_rebuilding_forever() {
    let server = Rc::default();
    let mut client = Client::new(&server);
    let trace = client.start_trace();
    client.edit(b"local");
    server.page(0, false);
    server.reject_once.set(Some("upload_not_sealed"));
    assert_eq!(push(&client).unwrap().mutations_pushed, 0);
    assert!(server.cancelled.take());
    server.reject_once.set(Some("invalid_upload"));
    assert_eq!(push(&client).err().as_deref(), Some("invalid_upload"));
    assert_eq!(server.puts.get(), 2);
    assert_eq!(client.0.cursor.get(), 0);
    assert!(client.state().dirty.unwrap().queued_block());
    assert_eq!(client.received(), b"local");
    let steps = upload_steps(&trace);
    assert!(steps.contains(&Step::Rebuild { first: true }));
    assert!(steps.contains(&Step::Rebuild { first: false }));
    assert!(steps.contains(&Step::Rejected(log::Rejection::CancelAndRebuild)));
    assert!(steps.contains(&Step::Rejected(log::Rejection::Rebuild)));
}

#[test]
fn a_transient_commit_rejection_preserves_the_submitted_identity() {
    let server = Rc::default();
    let client = Client::new(&server);
    client.edit(b"local");
    server.page(0, false);
    server.reject_once.set(Some("unavailable"));
    assert_eq!(push(&client).err().as_deref(), Some("unavailable"));
    let pending = client.state().dirty.unwrap();
    assert!(pending.upload_commit());
    server.page(0, false);
    assert_eq!(push(&client).unwrap().mutations_pushed, 1);
    assert_eq!(server.commit.borrow()["mutationId"], pending.mutation_id);
    assert_eq!(server.puts.get(), 1);
}

#[test]
fn upload_expiry_in_flight_requires_a_fresh_base_check() {
    let mut client = interrupted_commit();
    let trace = client.start_trace();
    let server = &client.0.server;
    let journal = client.state();
    client.0.now.update(|n| n + 86_400_000 - 1);
    server.page(0, false);
    server.reject_once.set(Some("upload_expired"));
    server.commit_ms.set(1);
    assert_eq!(push(&client).unwrap().mutations_pushed, 0);
    assert!(server.reject_once.get().is_none());
    assert_eq!(client.state(), journal);

    // A peer changed the head before the next lookup. The rejected
    // request cannot be replaced with a fresh upload on the old base.
    server.page(33, true);
    let result = push(&client).unwrap();
    assert!(result.should_pull_after_push);
    assert_eq!(client.state(), journal);
    assert_eq!(server.puts.get(), 1);
    let steps = upload_steps(&trace);
    assert!(steps.contains(&Step::ReceiptWindow {
        at: log::CheckAt::Retry,
        retained: true
    }));
    assert!(steps.contains(&Step::ReceiptWindow {
        at: log::CheckAt::AfterReject,
        retained: false
    }));
    assert!(steps.contains(&Step::Base { same: false }));
    assert!(!steps.iter().any(|s| matches!(s, Step::Reopened { .. })));
}

#[test]
fn upload_replay_protects_the_entry_when_the_base_changes_after_listing() {
    let client = interrupted_commit();
    let server = &client.0.server;
    server.page(0, false);
    server.reject_once.set(Some("stale_revision"));
    let result = push(&client).unwrap();
    assert!(result.should_pull_after_push);
    assert_eq!(result.stale_mutations.len(), 1);
    assert_eq!(client.0.markers.borrow()[0].entry_id, id(2).to_string());
    assert_eq!(client.0.cursor.get(), 0);
    assert_eq!(server.puts.get(), 1);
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
        let mut next = restart(&b);
        let trace = next.start_trace();
        server.edit_on_commit.set(false);
        for _ in 0..2 {
            server.page(34, true);
            block_on(next.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
        }
        assert_eq!(next.state().base.revision, 2);
        assert_eq!(
            upload_steps(&trace)
                .iter()
                .filter(|e| matches!(e, Step::ExactEcho))
                .count(),
            1
        );
        assert_eq!(push(&next).unwrap().mutations_pushed, usize::from(late));
        assert_eq!(push(&next).unwrap().mutations_pushed, 0);
        assert_eq!(server.commits.borrow().len(), committed + usize::from(late));
    }
}

#[test]
fn a_failed_upload_does_not_block_unrelated_new_notes() {
    for case in ["unrelated", "duplicate", "present", "excluded"] {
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
        let copy = block_on(store::local_at(&next.0.tables, "copy.md"))
            .unwrap()
            .unwrap();
        if case == "present" || case == "unrelated" {
            assert_ne!(copy.entry_id, dispatched.entry_id);
        }
        if case == "duplicate" {
            let other = block_on(store::local_at(&next.0.tables, "other.md"))
                .unwrap()
                .unwrap();
            assert_ne!(copy.entry_id, other.entry_id);
        }
    }
}

#[test]
fn an_unseen_successor_protects_a_newer_peer_edit_after_a_lost_reply() {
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
    assert_eq!(push(&next).unwrap().mutations_pushed, 0);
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
fn a_delete_during_put_does_not_erase_a_winning_edit() {
    use futures_util::FutureExt;
    let (a, b) = pair();
    let server = &b.0.server;
    b.edit(b"submitted");
    server.pause_note.arm();
    let queue = b.queue();
    let mut send = Box::pin(queue.push(vec![], || false));
    assert!(send.as_mut().now_or_never().is_none());
    b.writer().files.borrow_mut().remove(PATH);
    super::scan::scan(&b);
    server.pause_note.resume();
    assert_eq!(block_on(send).unwrap().mutations_pushed, 0);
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
    let (a, b) = pair();
    let server = &b.0.server;
    b.edit(b"local");
    server.reject_once.set(Some("stale_revision"));
    assert!(push(&b).unwrap().should_pull_after_push);
    assert_eq!(b.0.markers.borrow()[0].path, PATH);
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
fn a_restart_after_the_hold_cannot_resend_the_rejected_request() {
    let (a, b) = pair();
    let server = &a.0.server;
    b.edit(b"edit");
    server.reject_once.set(Some("stale_revision"));
    assert!(push(&b).unwrap().should_pull_after_push);
    assert_eq!(b.0.markers.borrow()[0].revision, 2);
    assert!(b.state().dirty.unwrap().queued_block());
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

#[test]
fn an_expired_receipt_without_a_retained_version_cannot_confirm_publication() {
    let mut client = interrupted_commit();
    let trace = client.start_trace();
    client.0.now.update(|ms| ms + 86_400_001);
    let state = client.state();
    let resources = Resources {
        entries: vec![state.entry_id.clone()],
        paths: vec![PATH.into()],
    };
    let result = block_on(
        client
            .blocks()
            .recover_receipt(&state, PATH, &resources, None),
    )
    .unwrap();
    assert_eq!(result, receipt::Receipt::Reopen);
    assert_eq!(client.state(), state);
    let steps = upload_steps(&trace);
    assert!(steps.contains(&Step::Recover {
        upload: true,
        push: false,
        retained: false,
        result: log::Recovery::History
    }));
    let missing = Step::History {
        observed: Some(log::History::Missing),
        confirmed: Some(false),
    };
    assert!(steps.contains(&missing));
    let tampered = Step::History {
        observed: Some(log::History::Missing),
        confirmed: Some(true),
    };
    assert_eq!(
        crate::transfer::v3::evidence::replay(tampered),
        Some(Ok(missing))
    );
    assert!(
        !steps
            .iter()
            .any(|e| matches!(e, Step::Dispatch { .. } | Step::Acknowledged(_)))
    );
}
