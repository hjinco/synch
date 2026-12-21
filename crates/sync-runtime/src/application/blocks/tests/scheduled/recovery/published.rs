//! Another entry reached the server at the old name during an interrupted move.
use super::*;

mod saves;

fn publish_recreated_name(client: &Client) -> store::Record {
    // The fixture serves a single block. Keep the moved entry's payload
    // available for its queued page after publishing the independent entry.
    let body = client.0.server.body.borrow().clone();
    let key = id(3).to_string();
    let progress = block_on(client.queue().push(vec![key.clone()], || {
        client.0.tables.get(&key).unwrap().base_revision == 1
    }))
    .unwrap();
    assert_eq!(progress.mutations_pushed, 1);
    let published = client.0.tables.get(&key).unwrap();
    assert_eq!(published.base_revision, 1);
    client.0.server.body.replace(body);
    published
}

#[test]
fn a_move_can_replay_after_the_new_file_at_its_old_name_was_published() {
    for (local, remote) in [
        (b"initial".as_slice(), b"initial".as_slice()),
        (b"initial", b"second"),
        (b"mine", b"second"),
    ] {
        for (before, newer) in [(true, false), (false, false), (true, true), (false, true)] {
            let (a, b) = pair();
            b.change(Some((MOVED, local)));
            b.recreate_source();
            a.change(Some(("remote.md", remote)));
            block_on(a.queue().push(vec![], || false)).unwrap();
            let b = interrupt(&b, before);
            let server = &a.0.server;
            if !newer {
                server.page(34, true);
            }
            let published = publish_recreated_name(&b);
            if newer {
                a.change(Some(("remote.md", b"new edit")));
                block_on(a.queue().push(vec![], || false)).unwrap();
                server.page(36, true);
            }
            block_on(b.queue().pull(None)).unwrap();
            assert_eq!(
                b.state().base.revision,
                if newer { 3 } else { 2 },
                "before {before} newer {newer}, local {local:?}, remote {remote:?}"
            );
            assert_eq!(b.state().base.path.as_deref(), Some("remote.md"));
            let files = b.writer().files.borrow();
            assert_eq!(
                files["remote.md"],
                if newer {
                    b"new edit".as_slice()
                } else {
                    remote
                }
            );
            assert_eq!(files[PATH], b"new");
            if local == b"mine" {
                assert!(
                    files
                        .iter()
                        .any(|(p, v)| p.contains("(conflict ") && v == local)
                );
            }
            assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        }
    }
}

#[test]
fn a_delete_can_replay_after_the_new_file_at_its_old_name_was_published() {
    for (before, newer) in [(true, false), (false, false), (true, true), (false, true)] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"mine")));
        b.recreate_source();
        restore::delete_with_history(&a);
        let b = interrupt(&b, before);
        let server = &a.0.server;
        server.page(34, true);
        // Keep the page containing the deletion before publishing another entry.
        if newer {
            assert_eq!(restore::restore_deleted(&a).1.len(), 1);
            server.restore_source.set(None);
            server.page(35, true);
            block_on(a.queue().pull(None)).unwrap();
            a.change(None);
            block_on(a.queue().push(vec![], || false)).unwrap();
            server.page(36, true);
        }
        let published = publish_recreated_name(&b);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(
            b.state().base.revision,
            if newer { 4 } else { 2 },
            "before {before}, newer {newer}"
        );
        assert!(b.state().base.deleted);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), 2);
        assert!(
            files
                .iter()
                .any(|(p, v)| p.contains("(conflict ") && v == b"mine")
        );
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    }
}

fn late_merge(planning: bool, destination: &str) -> (Client, Client, Vec<u8>, store::Record) {
    late_merge_with(planning, destination, b"mine\nb\nc\n", b"a\nb\ntheirs\n")
}

fn late_merge_with(
    planning: bool,
    destination: &str,
    local: &[u8],
    remote: &[u8],
) -> (Client, Client, Vec<u8>, store::Record) {
    let (a, b, body) = changes::markdown_base(b"a\nb\nc\n");
    b.change(Some((MOVED, local)));
    if planning {
        assert!(
            block_on(b.blocks().start_plan(
                id(2),
                MOVED,
                FileDigest::of(local),
                Some(b.state()),
                true
            ))
            .unwrap()
            .is_some()
        );
    }
    b.recreate_source();
    a.change(Some(("remote.md", b"a\nb\nc\n")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    let b = interrupt(&b, true);
    let published = publish_recreated_name(&b);
    a.change(Some((destination, remote)));
    block_on(a.queue().push(vec![], || false)).unwrap();
    (a, b, body, published)
}

fn resume_merge(client: &Client, cursor: u64, body: Vec<u8>) -> Result<(), String> {
    let server = &client.0.server;
    server.retained.replace(Some(body));
    server.page(cursor, true);
    block_on(client.queue().pull(None))
}

#[test]
fn a_late_merge_cannot_reclaim_the_original_name_after_it_was_published() {
    for fault in [
        None,
        Some((Point::BeforeEntryCommit, 2)),
        Some((Point::EntryStored, 2)),
        Some((Point::BeforeEntryCommit, 3)),
    ] {
        let (_a, mut b, body, published) = late_merge(false, "remote.md");
        if let Some((point, n)) = fault {
            b.0.tables.faults.fail(point, n);
            assert!(resume_merge(&b, 36, body.clone()).is_err(), "{fault:?}");
            b = restart(&b);
            assert_eq!(b.state().base.revision, 1);
            assert_eq!(
                b.state().merge_output().is_some(),
                point == Point::EntryStored || n == 3
            );
            assert_eq!(
                b.writer().files.borrow()["remote.md"],
                if n == 3 {
                    b"mine\nb\ntheirs\n".as_slice()
                } else {
                    b"mine\nb\nc\n"
                }
            );
        }
        resume_merge(&b, 36, body).unwrap();
        assert_eq!(b.state().base.revision, 3, "{fault:?}");
        assert!(b.state().dirty.unwrap().queued_block());
        assert!(
            !b.0.tables
                .get(&id(2).to_string())
                .unwrap()
                .extra
                .contains_key("v3MergeOutput")
        );
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files["remote.md"], b"mine\nb\ntheirs\n");
        assert_eq!(files.len(), 2);
    }
}

#[test]
fn a_save_after_an_interrupted_merge_is_not_acknowledged_as_the_output() {
    for (point, n) in [(Point::EntryStored, 2), (Point::BeforeEntryCommit, 3)] {
        let (_a, b, body, published) = late_merge(false, "remote.md");
        b.0.tables.faults.fail(point, n);
        assert!(resume_merge(&b, 36, body.clone()).is_err());
        let b = restart(&b);
        let before = b.state();
        let save = b"mine\nb\nedited\n";
        b.write_at("remote.md", save);
        resume_merge(&b, 36, body).unwrap();
        assert_eq!(b.state(), before);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files["remote.md"], save);
        assert_eq!(files.len(), 2);
    }
}

#[test]
fn a_superseding_edit_can_resume_either_side_of_the_conditional_merge() {
    for (point, n) in [
        (Point::BeforeEntryCommit, 3),
        (Point::EntryStored, 2),
        (Point::BeforeEntryCommit, 2),
    ] {
        for (path, append) in [
            ("remote.md", false),
            ("again.md", false),
            ("remote.md", true),
            ("again.md", true),
        ] {
            let (a, b, body, published) = late_merge(false, "remote.md");
            let server = &a.0.server;
            let latest = server.remote();
            let previous = server.body.borrow().clone();
            b.0.tables.faults.fail(point, n);
            assert!(resume_merge(&b, 36, body.clone()).is_err());
            let b = restart(&b);
            if append {
                let mut edited = b.writer().files.borrow()["remote.md"].clone();
                edited.extend_from_slice(b"extra\n");
                b.write_at("remote.md", &edited);
            }
            a.change(Some((path, b"a\nb\nfinal\n")));
            block_on(a.queue().push(vec![], || false)).unwrap();
            let base = if n == 3 {
                server.history.replace(Some(json!({
                    "entryId":id(2),"hasMore":false,"versions":[{
                        "versionId":"v3","op":"upsert","reason":"auto","sourceRevision":3,
                        "contentRef":latest.content_ref, "rootCipherBytes":latest.root_cipher_bytes,
                        "encryptedMetadata":latest.encrypted_metadata,"capturedAt":940
                    }]
                })));
                previous
            } else {
                body
            };
            resume_merge(&b, 37, base).unwrap();
            assert_eq!(
                b.state().base.revision,
                4,
                "{point:?} {n} {path} append={append}"
            );
            assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
            let files = b.writer().files.borrow();
            assert_eq!(files[PATH], b"new");
            assert_eq!(
                files[path],
                if append {
                    b"mine\nb\nfinal\nextra\n".as_slice()
                } else {
                    b"mine\nb\nfinal\n"
                }
            );
            assert_eq!(files.len(), 2);
        }
    }
}

#[test]
fn a_queued_upload_plan_does_not_block_a_late_merge() {
    let (_a, b, body, published) = late_merge(true, "remote.md");
    assert_eq!(
        b.state().dirty.unwrap().upload_phase(),
        Some(store::UploadPhase::Planning)
    );
    resume_merge(&b, 36, body).unwrap();
    assert_eq!(b.state().base.revision, 3);
    assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    assert_eq!(b.writer().files.borrow()["remote.md"], b"mine\nb\ntheirs\n");
}

#[test]
fn a_newer_head_at_the_local_name_merges_before_applying_the_conflict_policy() {
    for interrupted in [false, true] {
        let (_a, mut b, body, published) = late_merge(false, MOVED);
        b.0.prefer_remote.set(true);
        if interrupted {
            b.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
            assert!(resume_merge(&b, 36, body.clone()).is_err());
            b = restart(&b);
            b.0.prefer_remote.set(true);
        }
        resume_merge(&b, 36, body).unwrap();
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files[MOVED], b"mine\nb\ntheirs\n");
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), 2);
    }
}

#[test]
fn expired_merge_history_preserves_the_moved_preimage_in_a_conflict_copy() {
    for (point, n, path, again) in [
        (Point::BeforeEntryCommit, 2, "remote.md", false),
        (Point::EntryStored, 2, "remote.md", false),
        (Point::EntryStored, 2, MOVED, true),
        (Point::EntryStored, 2, "remote.md", true),
    ] {
        let (a, b, body, published) = late_merge(false, path);
        b.0.tables.faults.fail(point, n);
        assert!(resume_merge(&b, 36, body).is_err());
        let mut b = restart(&b);
        let server = &a.0.server;
        server
            .history
            .replace(Some(json!({"entryId":id(2),"hasMore":false,"versions":[]})));
        if again {
            b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
            server.page(36, true);
            assert!(block_on(b.queue().pull(None)).is_err());
            b = restart(&b);
            assert!(b.state().merge_output().is_none());
        }
        server.page(36, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.state().base.revision, 3, "{point:?} {path} {again}");
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        assert!(
            !b.0.tables
                .get(&id(2).to_string())
                .unwrap()
                .extra
                .contains_key("v3MergeOutput")
        );
        let files = b.writer().files.borrow();
        assert_eq!(files[path], b"a\nb\ntheirs\n");
        assert_eq!(files[PATH], b"new");
        assert!(
            files
                .iter()
                .any(|(p, bytes)| p.contains("(conflict ") && bytes == b"mine\nb\nc\n")
        );
        assert_eq!(files.len(), 3);
    }
}

#[test]
fn an_excluded_copy_cannot_leave_an_abandoned_merge_over_a_remote_replacement() {
    for (n, newer) in [(1, false), (2, false), (2, true)] {
        let (a, b, body, published) = late_merge(false, MOVED);
        b.0.tables.faults.fail(Point::EntryStored, 2);
        assert!(resume_merge(&b, 36, body).is_err());
        let mut b = restart(&b);
        let copy = b.state().conflict_path().unwrap();
        let server = &a.0.server;
        server
            .history
            .replace(Some(json!({"entryId":id(2),"hasMore":false,"versions":[]})));
        for first in [true, false] {
            b.0.prefer_remote.set(true);
            b.0.excluded.borrow_mut().push(copy.clone());
            if !first && newer {
                a.change(Some((MOVED, b"latest")));
                block_on(a.queue().push(vec![], || false)).unwrap();
            }
            server.page(if !first && newer { 37 } else { 36 }, true);
            if first {
                b.0.tables.faults.fail(Point::BeforeEntryCommit, n);
                assert!(block_on(b.queue().pull(None)).is_err());
                b = restart(&b);
            } else {
                block_on(b.queue().pull(None)).unwrap();
            }
        }
        if n == 2 {
            // With the replacement already visible, an earlier policy
            // might have made a copy. Do not assume it is absent.
            assert!(b.state().merge_output().is_none());
            assert_eq!(b.state().base.revision, 1);
            assert_eq!(b.writer().files.borrow()[MOVED], b"a\nb\ntheirs\n");
            b.0.excluded.borrow_mut().clear();
            server.page(if newer { 37 } else { 36 }, true);
            block_on(b.queue().pull(None)).unwrap();
        }
        assert_eq!(
            b.state().base.revision,
            if newer { 4 } else { 3 },
            "{n} {newer}"
        );
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(
            files[MOVED],
            if newer {
                b"latest".as_slice()
            } else {
                b"a\nb\ntheirs\n"
            }
        );
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), 2);
    }
}

#[test]
fn an_excluded_conflict_copy_holds_only_the_affected_move_until_reinclusion() {
    for already_moved in [false, true] {
        let (a, b, body, published) = late_merge(false, MOVED);
        b.0.tables.faults.fail(Point::EntryStored, 2);
        assert!(resume_merge(&b, 36, body).is_err());
        let b = restart(&b);
        let copy = b.state().conflict_path().unwrap();
        let server = &a.0.server;
        server
            .history
            .replace(Some(json!({"entryId":id(2),"hasMore":false,"versions":[]})));
        if already_moved {
            // Crash between moving the verified edit aside and creating
            // the replacement from a staged remote revision.
            server.page(36, true);
            b.0.tables.faults.fail(Point::EntryStored, 1);
            assert!(block_on(b.queue().pull(None)).is_err());
            assert!(b.state().merge_output().is_none());
            let original = b.writer().files.borrow_mut().remove(MOVED).unwrap();
            b.write_at(&copy, &original);
        }
        b.0.excluded.borrow_mut().push(copy.clone());
        let before = b.writer().files.borrow().clone();
        server.page(36, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(*b.writer().files.borrow(), before);
        assert_eq!(b.state().base.revision, 1);
        b.0.excluded.borrow_mut().clear();
        server.page(36, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
        let files = b.writer().files.borrow();
        assert_eq!(files[MOVED], b"a\nb\ntheirs\n");
        assert_eq!(files[&copy], b"mine\nb\nc\n");
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), 3);
    }
}

#[test]
fn a_recreated_preimage_source_cannot_replace_the_journal_after_the_merge_move() {
    let (_a, b, body, published) = late_merge(false, "remote.md");
    b.0.tables.faults.fail(Point::BeforeEntryCommit, 2);
    assert!(resume_merge(&b, 36, body.clone()).is_err());
    let b = restart(&b);
    let journal = b.state();
    b.write_at(MOVED, b"mine\nb\nc\nextra");
    let before = b.writer().files.borrow().clone();
    resume_merge(&b, 36, body.clone()).unwrap();
    assert_eq!(b.state(), journal);
    assert_eq!(*b.writer().files.borrow(), before);
    b.writer().files.borrow_mut().remove(MOVED).unwrap();
    resume_merge(&b, 36, body).unwrap();
    assert_eq!(b.state().base.revision, 3);
    assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), published);
    assert_eq!(b.writer().files.borrow()["remote.md"], b"mine\nb\ntheirs\n");
}
