use super::{changes::pair, *};
use crate::test_support::faults::Point;

const TO: &str = "archive/moved.md";
const OTHER: &str = "other.md";

fn push(client: &Client) -> usize {
    block_on(client.queue().push(vec![], || false))
        .unwrap()
        .mutations_pushed
}

fn pull(client: &Client) -> Result<(), String> {
    client.0.server.page(34, true);
    block_on(client.queue().pull(None))
}

fn restart(client: &Client) -> Client {
    let next = Client::new(&client.0.server);
    client.0.tables.reopen_into(&next.0.tables);
    next.writer().files.replace(client.writer().files.take());
    next.0.next.set(600);
    next
}

fn independent_changes(edit_first: bool) -> (Client, Client) {
    let (a, b) = pair();
    if edit_first {
        a.push(1, b"new contents").unwrap();
        b.change(Some((TO, b"initial")));
    } else {
        a.change(Some((TO, b"initial")));
        assert_eq!(push(&a), 1);
        b.edit(b"new contents");
    }
    (a, b)
}

// The shared cases cover the final vault in both orders. Inspect the
// intermediate block state and the exact next request while they are visible.
fn assert_single_rebase(a: &Client, b: &Client, edit_first: bool) {
    let remote = a.state().remote.unwrap();
    pull(b).unwrap();
    let state = b.state();
    assert!(state.editable_v3(crate::VAULT_KEY_VERSION));
    assert_eq!(state.base.revision, 2);
    assert_eq!(state.base.v3, remote.v3);
    assert_eq!(state.local.unwrap().path.as_deref(), Some(TO));
    let pending = state.dirty.unwrap();
    assert!(pending.queued_block());
    assert_eq!(pending.base_revision, 2);
    assert_eq!(pending.v3 == remote.v3, edit_first);

    assert_eq!(push(b), 1);
    let server = &a.0.server;
    let commit = server.commit.borrow();
    assert_eq!(commit["entryId"], json!(id(2)));
    assert_eq!(commit["baseRevision"], 2);
    assert_eq!(commit.get("transferId").is_none(), edit_first);
    assert_eq!(server.puts.get(), 2);
    assert_eq!(b.state().base.path.as_deref(), Some(TO));
    assert_eq!(b.writer().files.borrow().len(), 1);
    assert_eq!(b.writer().files.borrow()[TO], b"new contents");
}

#[test]
fn only_a_pending_content_edit_requires_a_transfer_after_rebase() {
    for edit_first in [false, true] {
        let (a, b) = independent_changes(edit_first);
        assert_single_rebase(&a, &b, edit_first);
    }
}

#[test]
fn an_interrupted_entry_commit_rebases_once_from_the_previous_revision() {
    for edit_first in [false, true] {
        let (a, b) = independent_changes(edit_first);
        b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
        assert!(pull(&b).is_err());
        assert_eq!(b.writer().files.borrow()[TO], b"new contents");
        assert_eq!(b.state().base.revision, 1);
        assert_single_rebase(&a, &restart(&b), edit_first);
    }
}

#[test]
fn combined_remote_move_and_edit_checks_both_paths_before_installing() {
    let (a, b) = pair();
    a.change(Some((TO, b"new contents")));
    assert_eq!(push(&a), 1);
    b.write_at(TO, b"new contents");
    let before = b.state();
    pull(&b).unwrap();
    assert_eq!(b.state(), before);
    assert_eq!(b.received(), b"initial");
    assert_eq!(
        b.writer().files.borrow_mut().remove(TO).unwrap(),
        b"new contents"
    );
    let body = a.0.server.body.borrow().clone();
    *a.0.server.body.borrow_mut().last_mut().unwrap() ^= 1;
    assert!(pull(&b).is_err());
    assert_eq!(b.received(), b"initial");
    assert_eq!(b.state(), before);
    a.0.server.body.replace(body);
    pull(&b).unwrap();
    assert_eq!(b.0.cursor.get(), 34);
    assert_eq!(b.writer().files.borrow()[TO], b"new contents");
    assert_eq!(b.writer().files.borrow().len(), 1);
    assert_eq!(b.state().base.path.as_deref(), Some(TO));
    assert_eq!(b.state().base.v3, a.state().base.v3);
}

#[test]
fn a_late_save_at_the_local_name_remains_editable() {
    use futures_util::FutureExt;
    let (a, b) = pair();
    a.push(1, b"remote edit").unwrap();
    b.change(Some((TO, b"initial")));
    b.0.tables.faults.pause(Point::EntryStored, 1);
    b.0.server.page(34, true);
    let queue = b.queue();
    let mut attempt = Box::pin(queue.pull(None));
    assert!(attempt.as_mut().now_or_never().is_none());
    b.0.tables.faults.assert_paused(Point::EntryStored);
    b.write_at(TO, b"new local save");
    b.0.tables.faults.resume();
    block_on(attempt).unwrap();
    assert_eq!(b.writer().files.borrow()[TO], b"new local save");
    assert!(b.state().editable_v3(crate::VAULT_KEY_VERSION));
    assert_eq!(b.state().local.unwrap().path.as_deref(), Some(TO));
    assert_eq!(
        b.state().dirty.unwrap().hash,
        Some(digest(&FileDigest::of(b"new local save").sha256))
    );
    assert_eq!(push(&b), 0);
}

#[test]
fn an_occupied_destination_holds_both_claims_but_allows_an_unrelated_upload() {
    let (a, b) = pair();
    a.change(Some((TO, b"initial")));
    assert_eq!(push(&a), 1);
    b.change(Some((OTHER, b"initial")));
    b.edit_at(id(4), TO, b"someone else");
    b.edit_at(id(5), "unrelated.md", b"independent");
    pull(&b).unwrap();
    assert_eq!(b.0.cursor.get(), 33);
    assert_eq!(b.writer().files.borrow()[TO], b"someone else");
    assert_eq!(b.writer().files.borrow()[OTHER], b"initial");
    a.0.server.page(34, false);
    assert_eq!(push(&b), 1);
    assert_eq!(a.0.server.commit.borrow()["entryId"], json!(id(5)));
    assert_eq!(push(&b), 0);
}

#[test]
fn competing_moves_and_deletes_obey_the_device_policy() {
    for prefer in [false, true] {
        let (a, b) = pair();
        a.change(None);
        assert_eq!(push(&a), 1);
        b.change(Some((TO, b"initial")));
        b.0.prefer_remote.set(prefer);
        pull(&b).unwrap();
        assert_eq!(b.0.cursor.get(), 34);
        assert!(b.state().base.deleted);
        assert_eq!(
            b.writer().files.borrow().values().any(|v| v == b"initial"),
            !prefer
        );
        assert_eq!(push(&b), usize::from(!prefer));
    }
}

#[test]
fn nonoverlapping_edits_merge_at_the_selected_name_in_both_orders() {
    for remote_move in [false, true] {
        let (a, b, body) = changes::markdown_edits(b"a\nb\nc\n", b"mine\nb\nc\n");
        b.0.prefer_remote.set(true);
        if remote_move {
            a.change(Some((TO, b"a\nb\ntheirs\n")));
            assert_eq!(push(&a), 1);
        } else {
            b.change(Some((TO, b"mine\nb\nc\n")));
            a.push(1, b"a\nb\ntheirs\n").unwrap();
        }
        a.0.server.retained.replace(Some(body));
        pull(&b).unwrap();
        assert_eq!(b.0.cursor.get(), 34);
        assert_eq!(b.writer().files.borrow().len(), 1);
        assert_eq!(b.writer().files.borrow()[TO], b"mine\nb\ntheirs\n");
        assert_eq!(b.state().dirty.unwrap().base_revision, 2);
        assert_eq!(push(&b), 1);
        assert_eq!(a.0.server.puts.get(), 3);
    }
}

#[test]
fn moving_to_txt_keeps_both_edits_separate_even_with_available_history() {
    let moved = "archive/moved.txt";
    let mine = b"mine\nb\nc\n";
    let theirs = b"a\nb\ntheirs\n";
    for remote_move in [false, true] {
        let (a, b, _) = changes::markdown_edits(b"a\nb\nc\n", mine);
        if remote_move {
            a.change(Some((moved, theirs)));
            assert_eq!(push(&a), 1);
        } else {
            b.change(Some((moved, mine)));
            a.push(1, theirs).unwrap();
        }
        let downloads = a.0.server.gets.get();
        pull(&b).unwrap();
        assert_eq!(b.0.cursor.get(), 34);
        // Only the incoming file is downloaded, never the common base.
        assert_eq!(a.0.server.gets.get(), downloads + 1);
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert_eq!(files[if remote_move { moved } else { PATH }], theirs);
        assert!(files.values().any(|v| v == mine));
    }
}

#[test]
fn same_destination_conflict_replays_after_the_remote_copy_is_visible() {
    let (a, b) = pair();
    a.change(Some((TO, b"theirs")));
    assert_eq!(push(&a), 1);
    b.change(Some((TO, b"mine")));
    let name = b
        .state()
        .conflict_path_for(a.state().remote.as_ref().unwrap())
        .unwrap();
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(pull(&b).is_err());
    let next = restart(&b);
    pull(&next).unwrap();
    assert_eq!(next.0.cursor.get(), 34);
    assert_eq!(next.writer().files.borrow()[TO], b"theirs");
    assert_eq!(next.writer().files.borrow()[&name], b"mine");
    assert_eq!(next.writer().files.borrow().len(), 2);
    assert_eq!(push(&next), 1);
}

#[test]
fn cancelling_a_conflict_after_publication_releases_every_path_and_reservation() {
    use futures_util::FutureExt;

    let (a, b) = pair();
    a.change(Some((TO, b"theirs")));
    assert_eq!(push(&a), 1);
    b.change(Some((TO, b"mine")));
    let copy = b
        .state()
        .conflict_path_for(a.state().remote.as_ref().unwrap())
        .unwrap();
    let locked = |path: &str| {
        let resources = Resources {
            entries: vec![],
            paths: vec![path.to_owned()],
        };
        b.0.coordinator
            .acquire(&resources, &[])
            .now_or_never()
            .is_none()
    };
    b.0.tables.faults.pause(Point::BeforeEntryCommit, 2);
    let queue = b.queue();
    b.0.server.page(34, true);
    let mut work = Box::pin(queue.pull(None));
    assert!(work.as_mut().now_or_never().is_none());
    b.0.tables.faults.assert_paused(Point::BeforeEntryCommit);
    assert_eq!(b.writer().files.borrow()[TO], b"theirs");
    assert_eq!(b.writer().files.borrow()[&copy], b"mine");
    // The old base is locked for ownership checks, but unrelated saves
    // there must still reach the watcher.
    assert!(locked(PATH));
    assert!(!b.0.events.contains(PATH));
    for path in [TO, &copy] {
        assert!(b.0.events.contains(path));
        assert!(locked(path));
    }
    assert!(!locked(OTHER));
    drop(work);
    b.0.tables.faults.resume();
    assert!(b.0.events.is_empty());
    assert_eq!(b.budget().usage().reserved, 0.);
    for path in [PATH, TO, &copy] {
        assert!(!locked(path));
    }
    assert_eq!(b.0.cursor.get(), 33);
    pull(&b).unwrap();
    assert_eq!(b.0.cursor.get(), 34);
    assert_eq!(b.writer().files.borrow().len(), 2);
    assert_eq!(b.writer().files.borrow()[TO], b"theirs");
    assert_eq!(b.writer().files.borrow()[&copy], b"mine");
    assert_eq!(push(&b), 1);
}

#[test]
fn cancelling_a_rename_over_a_local_deletion_keeps_the_journal_and_vacancy() {
    use futures_util::FutureExt;

    let (a, b) = pair();
    b.change(None);
    a.change(Some((TO, b"replacement")));
    assert_eq!(push(&a), 1);
    // The incoming bytes have been verified, but the replacement has not
    // been published. Cancellation must preserve both sides of the journal.
    b.0.tables.faults.pause(Point::EntryStored, 1);
    b.0.server.page(34, true);
    let queue = b.queue();
    let mut work = Box::pin(queue.pull(None));
    assert!(work.as_mut().now_or_never().is_none());
    b.0.tables.faults.assert_paused(Point::EntryStored);
    assert!(!b.0.events.contains(PATH));
    assert!(b.0.events.contains(TO));
    assert!(b.budget().usage().reserved > 0.);
    assert!(b.writer().files.borrow().is_empty());
    let journal = b.state();
    assert_eq!(journal.base.revision, 1);
    assert_eq!(journal.remote.as_ref().unwrap().revision, 2);
    assert_eq!(journal.dirty.as_ref().unwrap().op, Operation::Delete);
    drop(work);
    b.0.tables.faults.resume();
    assert!(b.0.events.is_empty());
    assert_eq!(b.budget().usage().reserved, 0.);

    let next = stale::restart(&b);
    next.write_at(TO, b"new occupant");
    pull(&next).unwrap();
    assert_eq!(next.writer().files.borrow()[TO], b"new occupant");
    assert_eq!(next.state(), journal);
    assert_eq!(next.0.cursor.get(), 33);
    next.writer().files.borrow_mut().remove(TO);
    pull(&next).unwrap();
    assert_eq!(next.writer().files.borrow()[TO], b"replacement");
    assert!(!next.writer().files.borrow().contains_key(PATH));
    assert_eq!(next.state().base.path.as_deref(), Some(TO));
    assert_eq!(next.0.cursor.get(), 34);
    assert!(next.state().dirty.is_none());
}

#[test]
fn a_late_occupant_is_neither_replaced_nor_uploaded_as_a_second_owner() {
    use futures_util::FutureExt;
    let (a, b) = pair();
    a.change(Some((TO, b"theirs")));
    assert_eq!(push(&a), 1);
    b.0.tables.faults.pause(Point::EntryStored, 1);
    b.0.server.page(34, true);
    let queue = b.queue();
    let mut attempt = Box::pin(queue.pull(None));
    assert!(attempt.as_mut().now_or_never().is_none());
    b.0.tables.faults.assert_paused(Point::EntryStored);
    b.write_at(TO, b"theirs");
    b.0.tables.faults.resume();
    block_on(attempt).unwrap();
    assert_eq!(b.received(), b"initial");
    assert_eq!(b.writer().files.borrow()[TO], b"theirs");
    assert_eq!(b.state().remote.unwrap().revision, 1);
    assert_eq!(b.0.cursor.get(), 33);
    scan::scan(&b);
    assert_eq!(push(&b), 0);
}

#[test]
fn an_excluded_local_rename_waits_for_reinclusion() {
    let (a, b) = pair();
    b.change(Some((TO, b"initial")));
    b.0.excluded.replace(vec!["archive/".into()]);
    a.push(1, b"edited").unwrap();
    pull(&b).unwrap();
    assert_eq!(b.0.markers.borrow()[0].path, TO);
    assert_eq!(b.writer().files.borrow()[TO], b"initial");
    assert_eq!(push(&b), 0);
    b.0.excluded.borrow_mut().clear();
    a.0.server.page(34, false);
    pull(&b).unwrap();
    assert_eq!(b.writer().files.borrow()[TO], b"edited");
    assert!(b.0.markers.borrow().is_empty());
    assert_eq!(push(&b), 1);
}

#[test]
fn an_interrupted_clean_merge_recovers_the_local_edit_at_the_new_name() {
    for fail_at in [2, 3] {
        let (a, b, body) = changes::markdown_edits(b"a\nb\nc\n", b"mine\nb\nc\n");
        a.change(Some((TO, b"a\nb\ntheirs\n")));
        assert_eq!(push(&a), 1);
        a.0.server.retained.replace(Some(body.clone()));
        b.0.tables.faults.fail(Point::BeforeEntryCommit, fail_at);
        assert!(pull(&b).is_err());
        let next = restart(&b);
        next.writer().compare_bytes.set(true);
        assert_eq!(next.writer().files.borrow().len(), 1);
        assert_eq!(next.state().base.revision, 1);
        if fail_at == 3 {
            assert!(next.state().editable_v3(crate::VAULT_KEY_VERSION));
            assert_eq!(next.state().local.unwrap().path.as_deref(), Some(TO));
            scan::scan(&next);
        }
        a.0.server.retained.replace(Some(body));
        pull(&next).unwrap();
        assert_eq!(next.0.cursor.get(), 34);
        assert_eq!(next.writer().files.borrow()[TO], b"mine\nb\ntheirs\n");
        assert_eq!(next.writer().files.borrow().len(), 1);
        assert_eq!(push(&next), 1);
    }
}

#[test]
fn identical_edits_keep_the_local_rename_without_history_or_another_upload() {
    for prefer in [false, true] {
        let (a, b) = pair();
        a.push(1, b"matching").unwrap();
        b.change(Some((TO, b"matching")));
        b.0.prefer_remote.set(prefer);
        pull(&b).unwrap();
        assert_eq!(b.0.cursor.get(), 34);
        assert_eq!(b.writer().files.borrow().len(), 1);
        assert_eq!(b.writer().files.borrow()[TO], b"matching");
        assert_eq!(a.0.server.gets.get(), 1);
        assert_eq!(push(&b), 1);
        assert_eq!(a.0.server.puts.get(), 2);
        assert_eq!(b.state().base.path.as_deref(), Some(TO));
        assert_eq!(b.state().base.v3, a.state().base.v3);
    }
}

fn interrupted_merge_move(reuse: bool) -> Client {
    let (a, b, body) = changes::markdown_edits(b"a\nb\nc\n", b"mine\nb\nc\n");
    if reuse {
        b.change(Some(("local.md", b"mine\nb\nc\n")));
        b.recreate_source();
    }
    a.change(Some((TO, b"a\nb\ntheirs\n")));
    assert_eq!(push(&a), 1);
    a.0.server.retained.replace(Some(body.clone()));
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(pull(&b).is_err());
    let next = restart(&b);
    next.writer().compare_bytes.set(true);
    assert_eq!(next.writer().files.borrow()[TO], b"mine\nb\nc\n");
    assert_eq!(next.state().base.revision, 1);
    assert_eq!(next.state().remote.unwrap().revision, 2);
    a.change(Some((TO, b"a\nb\nlatest\n")));
    assert_eq!(push(&a), 1);
    a.0.server.retained.replace(Some(body));
    a.0.server.page(35, true);
    next
}

#[test]
fn a_later_save_at_the_merge_destination_is_never_adopted_as_the_original_edit() {
    for changed in [b"oops\nb\nc\n".as_slice(), b"mine\nb", b"mine\nb\nc\nplus"] {
        let next = interrupted_merge_move(true);
        let journal = next.state();
        next.write_at(TO, changed);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.state(), journal);
        assert_eq!(next.writer().files.borrow()[TO], changed);
        assert_eq!(next.received(), b"new");
    }
}

#[test]
fn a_newer_head_can_supersede_an_interrupted_clean_merge_after_the_move() {
    for reuse in [false, true] {
        let next = interrupted_merge_move(reuse);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.state().base.revision, 3);
        assert_eq!(next.0.cursor.get(), 35);
        assert_eq!(next.writer().files.borrow()[TO], b"mine\nb\nlatest\n");
        assert_eq!(next.writer().files.borrow().len(), 1 + usize::from(reuse));
        if reuse {
            assert_eq!(next.received(), b"new");
        }
        assert_eq!(push(&next), 1 + usize::from(reuse));
        assert!(next.state().dirty.is_none());
    }
}

#[test]
fn a_save_after_the_merge_move_retries_the_merge_before_preferring_remote() {
    let (a, b, body) = changes::markdown_edits(b"a\nb\nc\n", b"mine\nb\nc\n");
    a.change(Some((TO, b"a\nb\ntheirs\n")));
    assert_eq!(push(&a), 1);
    a.0.server.retained.replace(Some(body.clone()));
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(pull(&b).is_err());
    let next = restart(&b);
    next.writer().compare_bytes.set(true);
    next.write_at(TO, b"mine\nb\nc\nextra\n");
    next.0.prefer_remote.set(true);
    let journal = next.state();
    next.0.deferred.set(false);
    pull(&next).unwrap();
    assert_eq!(next.state(), journal);
    assert_eq!(next.writer().files.borrow().len(), 1);
    assert_eq!(next.writer().files.borrow()[TO], b"mine\nb\nc\nextra\n");
    next.0.deferred.set(true);
    a.0.server.retained.replace(Some(body));
    pull(&next).unwrap();
    assert_eq!(next.state().base.revision, 2);
    assert_eq!(
        next.writer().files.borrow()[TO],
        b"mine\nb\ntheirs\nextra\n"
    );
    assert_eq!(push(&next), 1);
}
