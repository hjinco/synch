//! Initial pull can find an independently queued local create at the same path.
use super::{stale::restart, *};
use crate::test_support::faults::Point;

const MOVED: &str = "folder/moved.md";

#[test]
fn first_pull_retries_a_draft_collision_across_journal_and_move_interruptions() {
    for (point, commit) in [
        (Point::BeforeEntryCommit, 1),
        (Point::EntryStored, 1),
        (Point::BeforeEntryCommit, 2),
        (Point::EntryStored, 2),
    ] {
        let reader = Client::scheduled_reader();
        reader.writer().compare_bytes.set(true);
        reader.recreate_source();
        let draft = id(3).to_string();
        let original = reader.0.tables.get(&draft).unwrap().state();
        let remote = reader.0.server.remote();
        let target = block_on(reader.blocks().authenticate(&remote)).unwrap();
        let name = original.conflict_path_for(&target.row).unwrap();
        reader.0.tables.faults.fail(point, commit);
        assert!(
            block_on(reader.queue().pull(None)).is_err(),
            "{point:?} {commit}"
        );
        let next = restart(&reader);
        assert_eq!(next.0.cursor.get(), 0);
        if commit == 1 && matches!(point, Point::BeforeEntryCommit) {
            assert_eq!(next.0.tables.get(&draft).unwrap().state(), original);
            assert_eq!(next.received(), b"new");
        } else {
            assert!(next.0.tables.get(&draft).is_none());
            if next.state().dirty.is_some() {
                assert_eq!(
                    block_on(next.queue().push(vec![], || false))
                        .unwrap()
                        .mutations_pushed,
                    0
                );
            }
        }
        next.0.server.page(33, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 33);
        assert_eq!(next.received(), b"from scheduler");
        assert_eq!(next.writer().files.borrow().len(), 2);
        assert_eq!(next.writer().files.borrow()[&name], b"new");
        assert!(next.0.tables.get(&draft).is_none());
        assert!(next.state().dirty.is_none());
    }
}

#[test]
fn first_pull_does_not_adopt_a_draft_after_an_unreported_save() {
    let reader = Client::scheduled_reader();
    let bytes = b"from scheduler";
    let draft = block_on(
        reader
            .blocks()
            .new_draft(id(3), PATH, FileDigest::of(bytes)),
    )
    .unwrap();
    block_on(reader.blocks().write_block(draft)).unwrap();
    reader.write(b"late local save");
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.markers.borrow().len(), 1);
    assert_eq!(reader.received(), b"late local save");
    assert!(reader.0.tables.get(&id(3).to_string()).is_some());
    assert!(reader.0.tables.get(&id(2).to_string()).is_none());
    assert_eq!(reader.0.cursor.get(), 32);
    reader.0.server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 33);
    assert_eq!(reader.received(), bytes);
    assert!(
        reader
            .writer()
            .files
            .borrow()
            .values()
            .any(|v| v == b"late local save")
    );
}

#[test]
fn first_pull_clears_a_previous_path_hold_without_transferring_identical_content() {
    let reader = Client::scheduled_reader();
    let bytes = b"from scheduler";
    reader.write(bytes);
    let draft = block_on(
        reader
            .blocks()
            .new_draft(id(3), PATH, FileDigest::of(bytes)),
    )
    .unwrap();
    block_on(reader.blocks().write_block(draft)).unwrap();
    reader
        .0
        .markers
        .borrow_mut()
        .push(crate::execution::selection::Marker {
            entry_id: id(2).to_string(),
            path: PATH.into(),
            revision: 1,
        });
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), bytes);
    assert_eq!(reader.0.server.gets.get(), 0);
    assert_eq!(reader.0.cursor.get(), 33);
    assert!(reader.0.markers.borrow().is_empty());
    assert!(reader.0.tables.get(&id(3).to_string()).is_none());
    assert_eq!(reader.state().base.revision, 1);
    assert!(reader.state().dirty.is_none());
}

#[test]
fn first_pull_rechecks_a_newer_head_after_the_conflict_journal_was_saved() {
    for latest in [b"new".as_slice(), b"newer remote"] {
        let server = Rc::default();
        let writer = Client::new(&server);
        writer.push(0, b"remote").unwrap();
        server.page(33, true);
        let reader = Client::new(&server);
        reader.0.next.set(300);
        reader.writer().compare_bytes.set(true);
        reader.recreate_source();
        reader.0.tables.faults.fail(Point::EntryStored, 1);
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.received(), b"new");
        writer.push(1, latest).unwrap();
        server.page(34, true);
        let next = restart(&reader);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 34);
        assert_eq!(next.received(), latest);
        assert_eq!(next.state().base.revision, 2);
        let files = next.writer().files.borrow();
        assert_eq!(files.len(), if latest == b"new" { 1 } else { 2 });
        assert!(files.values().any(|v| v == b"new"));
    }
}

#[test]
fn first_pull_recovers_a_save_after_the_conflict_journal() {
    for saved in [b"a longer save".as_slice(), b"xyz", b"", b"from scheduler"] {
        let reader = Client::scheduled_reader();
        reader.writer().compare_bytes.set(true);
        reader.recreate_source();
        reader.0.tables.faults.fail(Point::EntryStored, 1);
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.received(), b"new");
        let next = restart(&reader);
        next.write(saved);
        next.0.server.page(33, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 33);
        assert_eq!(next.received(), b"from scheduler");
        let files = next.writer().files.borrow();
        assert_eq!(files.len(), if saved == b"from scheduler" { 1 } else { 2 });
        assert!(files.values().any(|v| v == saved));
        assert!(next.state().dirty.is_none());
    }
}

#[test]
fn first_pull_keeps_the_local_create_if_the_remote_name_was_released_during_restart() {
    for delete in [false, true] {
        let server = Rc::default();
        let writer = Client::new(&server);
        writer.push(0, b"remote").unwrap();
        server.page(33, true);
        let reader = Client::new(&server);
        reader.0.next.set(300);
        reader.writer().compare_bytes.set(true);
        reader.recreate_source();
        reader.0.tables.faults.fail(Point::EntryStored, 1);
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.received(), b"new");
        writer.change((!delete).then_some((MOVED, b"remote")));
        block_on(writer.queue().push(vec![], || false)).unwrap();
        server.page(34, true);
        let next = restart(&reader);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 34);
        assert_eq!(next.received(), b"new");
        assert_eq!(next.state().base.deleted, delete);
        if !delete {
            assert_eq!(next.writer().files.borrow()[MOVED], b"remote");
            assert_eq!(next.state().base.path.as_deref(), Some(MOVED));
        }
        assert_eq!(
            block_on(next.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_ne!(server.remote().entry_id, id(2));
    }
}

#[test]
fn first_pull_resolves_creates_queued_before_negotiating_v3() {
    for local in [b"from scheduler".as_slice(), b"different"] {
        let reader = Client::scheduled_reader();
        reader.writer().compare_bytes.set(true);
        reader.edit_at(id(3), PATH, local);
        let key = id(3).to_string();
        assert!(
            reader
                .0
                .tables
                .get(&key)
                .unwrap()
                .state()
                .dirty
                .unwrap()
                .queued_v2()
        );
        reader.0.server.page(33, false);
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 33);
        assert_eq!(reader.received(), b"from scheduler");
        assert!(reader.0.tables.get(&key).is_none());
        assert!(reader.0.markers.borrow().is_empty());
        let files = reader.writer().files.borrow();
        assert_eq!(files.len(), if local == b"from scheduler" { 1 } else { 2 });
        assert!(files.values().any(|v| v == local));
    }
}

#[test]
fn first_pull_adopts_a_verified_create_interrupted_before_upload_dispatch() {
    let reader = Client::scheduled_reader();
    let bytes = b"from scheduler";
    reader.write(bytes);
    let draft = block_on(
        reader
            .blocks()
            .new_draft(id(3), PATH, FileDigest::of(bytes)),
    )
    .unwrap();
    block_on(reader.blocks().write_block(draft)).unwrap();
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 33);
    assert_eq!(reader.received(), bytes);
    assert_eq!(reader.0.server.gets.get(), 0);
    assert!(reader.0.tables.get(&id(3).to_string()).is_none());
}

#[test]
fn first_pull_never_adopts_a_legacy_create_that_may_have_been_dispatched() {
    let reader = Client::scheduled_reader();
    let key = id(3).to_string();
    reader.edit_at(id(3), PATH, b"from scheduler");
    let mutation = reader
        .0
        .tables
        .get(&key)
        .unwrap()
        .state()
        .dirty
        .unwrap()
        .mutation_id;
    assert!(
        block_on(store::run(
            &reader.0.tables,
            Op::DispatchV2(vec![(key.clone(), mutation)])
        ))
        .unwrap()
    );
    let before = reader.0.tables.get(&key).unwrap();
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 32);
    assert_eq!(reader.0.tables.get(&key).unwrap(), before);
    assert!(reader.0.tables.get(&id(2).to_string()).is_none());
}

#[test]
fn first_pull_keeps_an_append_after_publication_under_either_conflict_policy() {
    for prefer_remote in [false, true] {
        let reader = Client::scheduled_reader();
        reader.0.prefer_remote.set(prefer_remote);
        reader.writer().compare_bytes.set(true);
        reader.recreate_source();
        reader.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.received(), b"from scheduler");
        assert_eq!(
            reader.writer().files.borrow().values().any(|v| v == b"new"),
            !prefer_remote
        );
        let next = restart(&reader);
        next.0.prefer_remote.set(prefer_remote);
        let saved = b"from scheduler\nnew paragraph";
        next.write(saved);
        next.0.server.page(33, true);
        block_on(next.queue().pull(None)).unwrap();
        assert_eq!(next.0.cursor.get(), 33);
        assert_eq!(next.received(), saved);
        assert_eq!(next.state().base.revision, 1);
        assert_eq!(
            next.state().dirty.unwrap().hash,
            Some(digest(&FileDigest::of(saved).sha256))
        );
        let files = next.writer().files.borrow();
        assert_eq!(files.len(), if prefer_remote { 1 } else { 2 });
        assert_eq!(files.values().any(|v| v == b"new"), !prefer_remote);
    }
}

#[test]
fn first_pull_does_not_mistake_an_extension_of_the_losing_draft_for_a_published_note() {
    let reader = Client::scheduled_reader();
    reader.0.prefer_remote.set(true);
    reader.writer().compare_bytes.set(true);
    let local = b"from scheduler\nlocal-only text";
    reader.write(local);
    let draft = block_on(
        reader
            .blocks()
            .new_draft(id(3), PATH, FileDigest::of(local)),
    )
    .unwrap();
    block_on(reader.blocks().write_block(draft)).unwrap();
    reader.0.tables.faults.fail(Point::EntryStored, 1);
    assert!(block_on(reader.queue().pull(None)).is_err());
    assert_eq!(reader.received(), local);
    let next = restart(&reader);
    next.0.prefer_remote.set(true);
    next.write(b"from scheduler\nlocal-only text\nmore");
    next.0.server.page(33, true);
    block_on(next.queue().pull(None)).unwrap();
    assert_eq!(next.0.cursor.get(), 33);
    assert_eq!(next.received(), b"from scheduler");
    assert!(next.state().dirty.is_none());
}
