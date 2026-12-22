//! A save can precede or follow the conditional write during a late merge.
use super::*;

#[test]
fn a_save_extending_the_installed_merge_uses_the_merged_revision_as_its_base() {
    for path in [MOVED, "remote.md"] {
        let (_a, b, body, published) = late_merge(false, path);
        b.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
        assert!(resume_merge(&b, 36, body.clone()).is_err());
        let b = restart(&b);
        let saved = b"mine\nb\ntheirs\nextra\n";
        assert_eq!(b.writer().files.borrow()[path], b"mine\nb\ntheirs\n");
        b.write_at(path, saved);
        resume_merge(&b, 36, body).unwrap();
        let state = b.state();
        assert_eq!(state.base.revision, 3, "{path}");
        assert!(state.merge_output().is_none());
        assert_eq!(state.dirty.unwrap().base_revision, 3);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        assert_eq!(b.writer().files.borrow()[PATH], b"new");
        assert_eq!(b.writer().files.borrow()[path], saved);
        for count in [1, 0] {
            assert_eq!(
                block_on(b.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                count
            );
        }
    }
}

#[test]
fn a_save_extending_the_moved_edit_still_merges_from_the_original_base() {
    for point in [Point::BeforeEntryCommit, Point::EntryStored] {
        let (_a, b, body, published) = late_merge(false, "remote.md");
        b.0.tables.faults.fail(point, 2);
        assert!(resume_merge(&b, 36, body.clone()).is_err());
        let b = restart(&b);
        assert_eq!(b.writer().files.borrow()["remote.md"], b"mine\nb\nc\n");
        b.write_at("remote.md", b"mine\nb\nc\nextra\n");
        resume_merge(&b, 36, body).unwrap();
        let state = b.state();
        assert_eq!(state.base.revision, 3, "{point:?}");
        assert!(state.merge_output().is_none());
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files["remote.md"], b"mine\nb\ntheirs\nextra\n");
        assert_eq!(files.len(), 2);
    }
}

#[test]
fn a_short_save_may_extend_the_edit_only_when_it_cannot_be_a_partial_merge() {
    for (remote, ambiguous) in [
        (b"a\nb\ntheirs\n".as_slice(), false),
        (b"a\nb\nc\nextra\n", true),
    ] {
        let (_a, b, body, published) = late_merge_with(false, "remote.md", b"mine\nb\nc\n", remote);
        b.0.tables.faults.fail(Point::EntryStored, 2);
        assert!(resume_merge(&b, 36, body.clone()).is_err());
        let b = restart(&b);
        let before = b.state();
        b.write_at("remote.md", b"mine\nb\nc\ne");
        resume_merge(&b, 36, body).unwrap();
        if ambiguous {
            assert_eq!(b.state(), before);
            assert_eq!(b.writer().files.borrow()["remote.md"], b"mine\nb\nc\ne");
        } else {
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(
                b.writer().files.borrow()["remote.md"],
                b"mine\nb\ntheirs\ne"
            );
        }
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    }
}

#[test]
fn an_append_that_matches_both_sides_of_a_merge_cannot_undo_a_remote_deletion() {
    let (_a, b, body, published) = late_merge_with(false, "remote.md", b"mine\nb\nc\n", b"a\nb\n");
    b.0.tables.faults.fail(Point::EntryStored, 2);
    assert!(resume_merge(&b, 36, body.clone()).is_err());
    let b = restart(&b);
    let before = b.state();
    let save = b"mine\nb\nc\nextra\n";
    b.write_at("remote.md", save);
    resume_merge(&b, 36, body).unwrap();
    assert_eq!(b.state(), before);
    assert_eq!(b.writer().files.borrow()["remote.md"], save);
    assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    assert_eq!(
        block_on(b.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
}

#[test]
fn an_appended_merge_cannot_hide_a_newer_head_behind_the_cursor() {
    for markers in [false, true] {
        let (a, b, body, published) = late_merge(false, "remote.md");
        b.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
        assert!(resume_merge(&b, 36, body).is_err());
        let b = restart(&b);
        let before = b.state();
        let save = b"mine\nb\ntheirs\nextra\n";
        b.write_at("remote.md", save);
        a.change(Some(("again.md", b"final\n")));
        block_on(a.queue().push(vec![], || false)).unwrap();
        b.0.cursor.set(37);
        b.0.markers.borrow_mut().clear();
        b.0.deferred.set(markers);
        if markers {
            b.0.tables.faults.fail(Point::EntryStored, 1);
            b.0.server.page(37, false);
            b.0.server.page(37, true);
            assert!(block_on(b.queue().pull(None)).is_err());
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(b.0.markers.borrow()[0].revision, 4);
        } else {
            omitted(&b, 37);
            assert_eq!(b.state(), before);
            assert!(b.0.markers.borrow().is_empty());
        }
        let b = restart(&b);
        omitted(&b, 37);
        assert_eq!(b.state().base.revision, 4);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files["again.md"], b"final\n");
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.values().filter(|v| v.as_slice() == save).count(), 1);
    }
}

#[test]
fn a_save_after_identical_edits_can_extend_either_side_of_the_same_merge() {
    let (_a, b, body, published) =
        late_merge_with(false, "remote.md", b"mine\nb\ntheirs\n", b"a\nb\ntheirs\n");
    b.0.tables.faults.fail(Point::EntryStored, 2);
    assert!(resume_merge(&b, 36, body.clone()).is_err());
    let b = restart(&b);
    let save = b"mine\nb\ntheirs\nextra\n";
    b.write_at("remote.md", save);
    resume_merge(&b, 36, body).unwrap();
    assert_eq!(b.state().base.revision, 3);
    assert_eq!(b.writer().files.borrow()["remote.md"], save);
    assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    assert_eq!(
        block_on(b.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
}

#[test]
fn a_released_original_name_does_not_cancel_a_clean_merge() {
    for save in [false, true] {
        let (_a, b, body, published) = late_merge(false, MOVED);
        b.0.tables.faults.fail(Point::EntryStored, 2);
        assert!(resume_merge(&b, 36, body.clone()).is_err());
        let b = restart(&b);
        let prior = published.state();
        let mut other = prior.clone();
        other.base.path = Some("other.md".into());
        other.remote.as_mut().unwrap().path = Some("other.md".into());
        other.local.as_mut().unwrap().path = Some("other.md".into());
        block_on(b.blocks().persist(Some(prior), other.into())).unwrap();
        b.writer().files.borrow_mut().remove(PATH).unwrap();
        b.write_at("other.md", b"new");
        b.0.prefer_remote.set(true);
        if save {
            b.write_at(MOVED, b"mine\nb\nc\nextra\n");
        }
        resume_merge(&b, 36, body).unwrap();
        assert_eq!(b.state().base.revision, 3);
        let files = b.writer().files.borrow();
        assert_eq!(
            files[MOVED],
            if save {
                b"mine\nb\ntheirs\nextra\n".as_slice()
            } else {
                b"mine\nb\ntheirs\n"
            }
        );
        assert_eq!(files["other.md"], b"new");
        assert_eq!(files.len(), 2);
    }
}
