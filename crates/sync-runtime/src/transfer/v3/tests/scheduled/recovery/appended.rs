//! A published replacement and its conflict copy can outlive the entry
//! write. A later save to the replacement must keep both identities.
use super::*;

const MINE: &[u8] = b"mine\nmiddle\nlast\n";
const THEIRS: &[u8] = b"remote\nmiddle\nlast\n";
const SAVE: &[u8] = b"remote\nmiddle\nlast\nthird save\n";

fn after_replacement(
    local: &str,
    remote: &str,
    reuse: bool,
    mine: &[u8],
) -> (Client, Client, String) {
    let (a, b) = pair();
    b.change(Some((local, mine)));
    if reuse {
        b.recreate_source();
    }
    a.change(Some((remote, THEIRS)));
    block_on(a.queue().push(vec![], || false)).unwrap();
    let b = interrupt(&b, false);
    let copy = b.state().conflict_path().unwrap();
    assert_eq!(b.writer().files.borrow()[&copy], mine);
    (a, b, copy)
}

#[test]
fn an_append_to_a_moved_replacement_preserves_the_published_conflict_copy() {
    for (local, remote, reuse, destination) in [
        (MOVED, MOVED, false, MOVED),
        (MOVED, MOVED, true, MOVED),
        (MOVED, PATH, true, MOVED),
        (MOVED, PATH, false, PATH),
        (PATH, MOVED, false, MOVED),
        (MOVED, "remote.md", true, "remote.md"),
    ] {
        let (_a, b, copy) = after_replacement(local, remote, reuse, MINE);
        let draft = b.0.tables.get(&id(3).to_string());
        assert_eq!(b.writer().files.borrow()[destination], THEIRS);
        b.write_at(destination, SAVE);
        omitted(&b, 35);
        assert_eq!(b.state().base.revision, 2, "{local} {remote} {reuse}");
        let edit = b.state().dirty.unwrap();
        assert!(edit.queued_block());
        assert_eq!(edit.base_revision, 2);
        assert_eq!(b.state().local.unwrap().path.as_deref(), Some(destination));
        assert_eq!(b.0.tables.get(&id(3).to_string()), draft);
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2 + usize::from(reuse));
        assert_eq!(files[destination], SAVE);
        assert_eq!(files[&copy], MINE);
        if reuse {
            assert_eq!(files[PATH], b"new");
        }
        drop(files);
        let b = restart(&b);
        for count in [2 + usize::from(reuse), 0] {
            assert_eq!(
                block_on(b.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                count
            );
        }
        assert_eq!(b.writer().files.borrow()[&copy], MINE);
        assert_eq!(b.writer().files.borrow()[destination], SAVE);
    }
}

#[test]
fn a_published_copy_and_shorter_appended_note_recover_atomically_after_restart() {
    let original = b"a much longer competing edit than the final appended note\n";
    for point in [Point::BeforeEntryCommit, Point::EntryStored] {
        let (_a, b, copy) = after_replacement(MOVED, MOVED, true, original);
        b.write_at(MOVED, SAVE);
        let before = b.state();
        b.0.tables.faults.fail(point, 1);
        b.0.server.page(35, true);
        assert!(block_on(b.queue().pull(None)).is_err());
        let b = restart(&b);
        let copied = block_on(store::local_at(&b.0.tables, &copy)).unwrap();
        if point == Point::BeforeEntryCommit {
            assert_eq!(b.state(), before);
            assert!(copied.is_none());
        } else {
            assert_eq!(b.state().base.revision, 2);
            assert!(copied.is_some());
        }
        for _ in 0..2 {
            b.0.server.page(35, true);
            block_on(b.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
            assert_eq!(b.state().base.revision, 2);
            assert!(b.state().dirty.unwrap().queued_block());
            let files = b.writer().files.borrow();
            assert_eq!(files[PATH], b"new");
            assert_eq!(files[MOVED], SAVE);
            assert_eq!(files[&copy], original);
            assert_eq!(files.len(), 3);
        }
        let recovered = block_on(store::local_at(&b.0.tables, &copy))
            .unwrap()
            .unwrap();
        if let Some(earlier) = copied {
            assert_eq!(earlier, recovered);
        }
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            3
        );
    }
}

#[test]
fn an_ambiguous_save_or_copy_cannot_advance_a_moved_conflict() {
    for (save, copy_body, excluded) in [
        (SAVE, b"other\nmiddle\nlast\n".as_slice(), false),
        (SAVE, MINE, true),
        (b"remote\nmiddle\nlast\n\xff", MINE, false),
        (b"remote\nmiddle\nlas", MINE, false),
        (b"unrelated file with a longer body", MINE, false),
    ] {
        let (_a, b, copy) = after_replacement(MOVED, MOVED, true, MINE);
        let journal = b.state();
        b.write_at(&copy, copy_body);
        b.write_at(MOVED, save);
        if excluded {
            b.0.excluded.borrow_mut().push(copy.clone());
        }
        let before = b.writer().files.borrow().clone();
        omitted(&b, 35);
        assert_eq!(b.state(), journal);
        assert!(
            block_on(store::local_at(&b.0.tables, &copy))
                .unwrap()
                .is_none()
        );
        assert_eq!(*b.writer().files.borrow(), before);
    }
}

#[test]
fn never_claim_a_recreated_source_as_a_published_append() {
    let (_a, b, _copy) = after_replacement(MOVED, "remote.md", true, MINE);
    b.write_at(MOVED, SAVE);
    b.write_at("remote.md", SAVE);
    let journal = b.state();
    let files = b.writer().files.borrow().clone();
    omitted(&b, 35);
    assert_eq!(b.state(), journal);
    assert_eq!(*b.writer().files.borrow(), files);
}

#[test]
fn a_superseding_move_or_deletion_keeps_the_copy_and_the_save_on_the_replacement() {
    for destination in [Some(MOVED), Some("again.md"), None] {
        let (a, b, copy) = after_replacement(MOVED, MOVED, true, MINE);
        b.write_at(MOVED, SAVE);
        let draft = b.0.tables.get(&id(3).to_string()).unwrap();
        a.change(destination.map(|path| (path, b"latest".as_slice())));
        block_on(a.queue().push(vec![], || false)).unwrap();
        omitted(&b, 35);
        assert_eq!(b.state().base.revision, 3, "{destination:?}");
        assert_eq!(b.state().base.deleted, destination.is_none());
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), draft);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files[&copy], MINE);
        assert_eq!(files.values().filter(|v| v.as_slice() == SAVE).count(), 1);
        if let Some(path) = destination {
            assert_eq!(files[path], b"latest");
        }
        assert_eq!(files.len(), 3 + usize::from(destination.is_some()));
    }
}

#[test]
fn published_copy_recovery_verifies_even_an_empty_or_multi_block_copy() {
    for mine in [vec![], vec![b'x'; sync_content::v3::MAX_BLOCK + 1]] {
        let (_a, b, copy) = after_replacement(MOVED, MOVED, true, &mine);
        b.write_at(MOVED, SAVE);
        omitted(&b, 35);
        assert_eq!(b.state().base.revision, 2, "copy size {}", mine.len());
        assert!(b.state().dirty.unwrap().queued_block());
        assert!(
            block_on(store::local_at(&b.0.tables, &copy))
                .unwrap()
                .is_some()
        );
        assert_eq!(b.writer().files.borrow()[&copy], mine);
        assert_eq!(b.writer().files.borrow()[MOVED], SAVE);
    }
}

#[test]
fn replay_without_markers_may_finish_only_the_current_replacement() {
    for newer in [false, true] {
        let (a, b, copy) = after_replacement(MOVED, MOVED, true, MINE);
        b.write_at(MOVED, SAVE);
        b.0.deferred.set(false);
        b.0.cursor.set(35);
        let journal = b.state();
        if newer {
            a.change(Some((MOVED, b"latest")));
            block_on(a.queue().push(vec![], || false)).unwrap();
        }
        omitted(&b, 35);
        if newer {
            assert_eq!(b.state(), journal);
            assert!(
                block_on(store::local_at(&b.0.tables, &copy))
                    .unwrap()
                    .is_none()
            );
            let b = restart(&b);
            omitted(&b, 35);
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(b.writer().files.borrow()[MOVED], b"latest");
            assert_eq!(b.writer().files.borrow()[&copy], MINE);
            assert!(b.writer().files.borrow().values().any(|v| v == SAVE));
        } else {
            assert_eq!(b.state().base.revision, 2);
            assert!(b.state().dirty.unwrap().queued_block());
            assert_eq!(b.writer().files.borrow()[MOVED], SAVE);
        }
    }
}
