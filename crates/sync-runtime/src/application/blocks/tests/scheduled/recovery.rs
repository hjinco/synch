use super::{changes::pair, stale::restart, *};
use crate::test_support::faults::Point;

mod appended;
mod published;

const MOVED: &str = "archive/moved.md";

fn interrupt(client: &Client, before_write: bool) -> Client {
    client.writer().compare_bytes.set(true);
    client.0.server.page(34, true);
    let (point, count) = if before_write {
        (Point::EntryStored, 1)
    } else {
        (Point::BeforeEntryCommit, 2)
    };
    client.0.tables.faults.fail(point, count);
    assert!(block_on(client.queue().pull(None)).is_err());
    let next = restart(client);
    assert_eq!(next.state().remote.unwrap().revision, 2);
    assert_eq!(next.state().base.revision, 1);
    next
}

fn omitted(client: &Client, seq: u64) {
    let server = &client.0.server;
    server.page(seq, false);
    server.page(seq, true);
    block_on(client.queue().pull(None)).unwrap();
    let requests = server.requests.borrow();
    let request = requests.last().unwrap();
    assert_eq!(request["entryIds"], json!([id(2)]));
    assert_eq!(request["targetCursor"], seq);
    assert_eq!(request["sinceCursor"], 0);
}

#[test]
fn omitted_install_verifies_the_disk_once_even_behind_the_cursor() {
    let (a, b) = pair();
    a.push(1, b"second").unwrap();
    let b = interrupt(&b, false);
    let server = &a.0.server;
    let gets = server.gets.get();
    b.0.cursor.set(34);
    omitted(&b, 34);
    assert_eq!(b.state().base.revision, 2);
    assert_eq!(server.gets.get(), gets);
    server.page(35, false);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.0.cursor.get(), 35);
}

#[test]
fn missing_id_and_stale_head_cannot_clear_an_install_or_checkpoint() {
    let (a, b) = pair();
    let server = &a.0.server;
    server.page(35, true);
    let stale = server.pages.borrow_mut().pop_front().unwrap();
    a.push(1, b"second").unwrap();
    let b = interrupt(&b, false);
    server.page(35, false);
    server.page(35, false);
    assert!(block_on(b.queue().pull(None)).is_err());
    server.pages.borrow_mut().push_back(stale);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.0.cursor.get(), 33);
    assert_eq!(b.state().base.revision, 1);
    assert_eq!(b.received(), b"second");
    omitted(&b, 35);
    assert_eq!(b.0.cursor.get(), 35);
}

#[test]
fn newer_revision_can_replace_either_verified_side_of_publication() {
    for before in [false, true] {
        let (a, b) = pair();
        a.push(1, b"second").unwrap();
        let b = interrupt(&b, before);
        a.push(2, b"latest").unwrap();
        let gets = a.0.server.gets.get();
        omitted(&b, 35);
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.received(), b"latest");
        assert_eq!(a.0.server.gets.get(), gets + 1);
        assert_eq!(b.0.cursor.get(), 35);
    }
}

#[test]
fn never_replace_a_prefix_or_later_save_during_omitted_replay() {
    for newer in [false, true] {
        for save in [
            b"sec".as_slice(),
            b"edited",
            b"unrelated edit",
            b"second v2\n\xff",
        ] {
            let (a, b) = pair();
            a.push(1, b"second v2").unwrap();
            let b = interrupt(&b, false);
            b.write(save);
            if newer {
                a.push(2, b"latest").unwrap();
            }
            let gets = a.0.server.gets.get();
            omitted(&b, 35);
            assert_eq!(b.0.cursor.get(), 34);
            assert_eq!(b.state().base.revision, 1);
            assert_eq!(b.state().remote.unwrap().revision, 2);
            assert_eq!(b.received(), save);
            assert_eq!(a.0.server.gets.get(), gets);
        }
    }
}

#[test]
fn replaying_a_verified_append_uses_the_installed_base_without_another_get() {
    for limit in [u64::MAX, u32::MAX.into()] {
        let (a, b) = pair();
        a.push(1, b"second v2").unwrap();
        let b = interrupt(&b, false);
        b.0.upload_limit.set(limit);
        let save = "second v2\n추가 내용\n".as_bytes();
        b.write(save);
        let server = &a.0.server;
        let gets = server.gets.get();
        omitted(&b, 35);
        server.page(35, true);
        block_on(b.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
        assert_eq!(b.received(), save);
        assert_eq!(server.gets.get(), gets);
        let before = server.commits.borrow().len();
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(server.commits.borrow().len(), before + 1);
        assert_eq!(server.commit.borrow()["baseRevision"], 2);
    }
}

#[test]
fn a_verified_append_survives_a_conflict_vacancy_and_a_superseding_head() {
    for (vacant, newer) in [(true, false), (true, true), (false, true)] {
        let (a, b) = pair();
        let server = &a.0.server;
        a.push(1, b"remote v2").unwrap();
        let b = if vacant {
            // The conflict copy has its own entry. The original path was
            // vacated before the replacement and its journal commit.
            b.edit(b"mine");
            server.page(34, true);
            b.0.tables.faults.fail(Point::EntryStored, 2);
            assert!(block_on(b.queue().pull(None)).is_err());
            assert!(b.state().local.is_none());
            restart(&b)
        } else {
            interrupt(&b, false)
        };
        let save = "remote v2\n추가 내용\n".as_bytes();
        b.write(save);
        b.0.upload_limit.set(u32::MAX.into());
        if newer {
            a.push(2, b"latest note").unwrap();
        }
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        let files = b.writer().files.borrow();
        assert_eq!(files.values().filter(|v| v.as_slice() == save).count(), 1);
        assert_eq!(files.values().any(|v| v == b"mine"), vacant);
        if newer {
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(files[PATH], b"latest note");
        } else {
            assert_eq!(b.state().base.revision, 2);
            assert!(b.state().dirty.unwrap().queued_block());
            assert_eq!(files[PATH], save);
        }
    }
}

#[test]
fn a_superseded_append_rechecks_the_reader_after_waiting_for_the_path() {
    use futures_util::FutureExt;
    let (a, b) = pair();
    a.push(1, b"second v2").unwrap();
    let b = interrupt(&b, false);
    let save = b"second v2 plus local";
    b.write(save);
    let journal = b.state();
    a.push(2, b"latest note").unwrap();
    a.0.server.page(35, true);
    let resources = Resources {
        entries: vec![],
        paths: vec![PATH.into()],
    };
    let lock = block_on(b.0.coordinator.acquire(&resources, &[])).unwrap();
    let queue = b.queue();
    let mut pull = Box::pin(queue.pull(None));
    assert!(pull.as_mut().now_or_never().is_none());
    b.0.reader_unavailable.set(true);
    drop(lock);
    block_on(pull).unwrap();
    assert_eq!(b.0.snapshot_reads.get(), 0);
    assert_eq!(b.state(), journal);
    assert_eq!(b.received(), save);
    b.0.reader_unavailable.set(false);
    a.0.server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.state().base.revision, 3);
    assert!(b.writer().files.borrow().values().any(|v| v == save));
}

#[test]
fn a_save_on_the_previous_note_before_publication_survives_replay() {
    for newer in [false, true] {
        for save in [
            b"initial local!".as_slice(),
            "initial 덧붙인 문장".as_bytes(),
        ] {
            let (a, b) = pair();
            a.push(1, b"initial remote").unwrap();
            let b = interrupt(&b, true);
            b.write(save);
            if newer {
                a.push(2, b"latest remote!").unwrap();
            }
            omitted(&b, 35);
            assert_eq!(b.0.cursor.get(), 35);
            assert_eq!(b.state().base.revision, if newer { 3 } else { 2 });
            assert!(b.0.markers.borrow().is_empty());
            assert_eq!(
                b.received(),
                if newer {
                    b"latest remote!"
                } else {
                    b"initial remote"
                }
            );
            let b = restart(&b);
            let files = b.writer().files.borrow();
            assert_eq!(files.len(), 2);
            assert!(
                files
                    .iter()
                    .any(|(path, body)| path.contains(" (conflict ") && body == save)
            );
            drop(files);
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
}

#[test]
fn an_incoming_note_that_extends_the_old_one_is_recognized_before_a_local_append() {
    for save in [b"initial remote".as_slice(), b"initial remote plus"] {
        let (a, b) = pair();
        a.push(1, b"initial remote").unwrap();
        let b = interrupt(&b, false);
        b.write(save);
        let gets = a.0.server.gets.get();
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.state().base.revision, 2);
        assert_eq!(
            b.state().dirty.is_some(),
            save.len() > b"initial remote".len()
        );
        assert_eq!(b.writer().files.borrow().len(), 1);
        assert_eq!(b.received(), save);
        assert_eq!(a.0.server.gets.get(), gets);
    }
}

#[test]
fn a_shorter_verified_append_survives_if_it_differs_from_the_incoming_prefix() {
    for superseded in [false, true] {
        let (a, b) = pair();
        a.push(1, b"initial remote and more").unwrap();
        let b = interrupt(&b, true);
        b.write(b"initial local");
        let server = &a.0.server;
        if superseded {
            let original = server.remote();
            server.retained.replace(Some(server.body.borrow().clone()));
            server.history.replace(Some(json!({
                "entryId":id(2),"hasMore":false,"versions":[{
                    "versionId":"old","op":"upsert","reason":"auto","sourceRevision":2,
                    "contentRef":original.content_ref, "rootCipherBytes":original.root_cipher_bytes,
                    "encryptedMetadata":original.encrypted_metadata,"capturedAt":905
                }]
            })));
            a.push(2, b"newest").unwrap();
        }
        let gets = server.gets.get();
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.state().base.revision, if superseded { 3 } else { 2 });
        assert!(b.0.markers.borrow().is_empty());
        assert_eq!(server.gets.get(), gets + 2);
        assert_eq!(
            b.received(),
            if superseded {
                b"newest".as_slice()
            } else {
                b"initial remote and more"
            }
        );
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert!(
            files
                .iter()
                .any(|(path, body)| path.contains(" (conflict ") && body == b"initial local")
        );
    }
}

#[test]
fn a_later_note_can_prove_a_missing_interrupted_version_in_full() {
    for latest in [
        b"initial remote and more".as_slice(),
        b"initial remote and more, plus a later edit",
    ] {
        let (a, b) = pair();
        a.push(1, b"initial remote and more").unwrap();
        let b = interrupt(&b, true);
        b.write(b"initial local");
        a.push(2, latest).unwrap();
        let server = &a.0.server;
        let gets = server.gets.get();
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.state().base.revision, 3);
        assert!(b.0.markers.borrow().is_empty());
        assert_eq!(server.gets.get(), gets + 2);
        assert_eq!(b.received(), latest);
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert!(
            files
                .iter()
                .any(|(path, body)| path.contains(" (conflict ") && body == b"initial local")
        );
    }
}

#[test]
fn a_later_note_cannot_authorize_an_ambiguous_short_save() {
    for (latest, save) in [
        (
            b"initial remote and MORE, different".as_slice(),
            b"initial local".as_slice(),
        ),
        (b"initial remote and more, extended", b"initial rem"),
    ] {
        let (a, b) = pair();
        a.push(1, b"initial remote and more").unwrap();
        let b = interrupt(&b, true);
        b.write(save);
        let journal = b.state();
        a.push(2, latest).unwrap();
        let gets = a.0.server.gets.get();
        omitted(&b, 35);
        assert_eq!(a.0.server.gets.get(), gets + 1);
        assert_eq!(b.0.cursor.get(), 34);
        assert_eq!(b.state(), journal);
        assert_eq!(b.received(), save);
    }
}

#[test]
fn a_short_save_is_held_if_the_journaled_version_is_gone_or_unverified() {
    for body in [b"initial local".as_slice(), b"initial\xff", b"unrelated"] {
        let (a, b) = pair();
        a.push(1, b"initial remote and more").unwrap();
        let b = interrupt(&b, true);
        b.write(body);
        let journal = b.state();
        if body == b"initial local" {
            a.push(2, b"newest").unwrap();
        }
        let gets = a.0.server.gets.get();
        omitted(&b, 35);
        assert_eq!(a.0.server.gets.get(), gets);
        assert_eq!(b.state(), journal);
        assert_eq!(b.received(), body);
    }
}

#[test]
fn a_damaged_reference_download_never_authorizes_an_upload_of_a_partial_file() {
    let (a, b) = pair();
    a.push(1, b"initial remote and more").unwrap();
    let b = interrupt(&b, true);
    b.write(b"initial local");
    let journal = b.state();
    let server = &a.0.server;
    server.body.borrow_mut()[0] ^= 1;
    server.page(35, true);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.0.cursor.get(), 33);
    assert_eq!(b.state(), journal);
    assert_eq!(b.received(), b"initial local");
    assert!(b.0.markers.borrow().is_empty());
}

#[test]
fn another_save_while_checking_a_short_note_is_verified_again() {
    for later in [
        b"initial remot".as_slice(),
        b"unrelated new",
        b"initial local plus",
    ] {
        let (a, b) = pair();
        a.push(1, b"initial remote and more").unwrap();
        let b = interrupt(&b, true);
        b.write(b"initial local");
        let journal = b.state();
        a.0.server.save_on_get.set(Some(later));
        omitted(&b, 35);
        assert_eq!(b.state(), journal);
        assert_eq!(b.received(), later);
        assert_eq!(b.0.cursor.get(), 34);
    }
}

#[test]
fn a_short_prefix_of_an_incoming_note_cannot_become_a_local_edit() {
    let (a, b) = pair();
    a.push(1, b"initial remote").unwrap();
    let b = interrupt(&b, true);
    b.write(b"initial rem");
    let journal = b.state();
    omitted(&b, 35);
    assert_eq!(b.state(), journal);
    assert_eq!(b.received(), b"initial rem");
    assert_eq!(b.0.cursor.get(), 34);
}

#[test]
fn restoring_an_edited_base_requires_a_durable_retry_for_the_remote_head() {
    for markers in [false, true] {
        let (a, b) = pair();
        a.push(1, b"initial remote").unwrap();
        let b = interrupt(&b, true);
        b.write(b"initial local!");
        b.0.cursor.set(35);
        b.0.deferred.set(markers);
        let before = b.state();
        if !markers {
            omitted(&b, 35);
            assert_eq!(b.state(), before);
            assert!(b.0.markers.borrow().is_empty());
            assert_eq!(b.received(), b"initial local!");
            continue;
        }
        b.0.tables.faults.fail(Point::EntryStored, 1);
        a.0.server.page(35, false);
        a.0.server.page(35, true);
        assert!(block_on(b.queue().pull(None)).is_err());
        let b = restart(&b);
        assert_eq!(b.0.markers.borrow()[0].revision, 2);
        assert_eq!(b.state().base.revision, 1);
        assert!(b.state().dirty.unwrap().queued_block());
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        omitted(&b, 35);
        assert_eq!(b.received(), b"initial remote");
        assert_eq!(b.state().base.revision, 2);
        assert!(b.0.markers.borrow().is_empty());
        assert!(
            b.writer()
                .files
                .borrow()
                .values()
                .any(|v| v == b"initial local!")
        );
    }
}

#[test]
fn a_replayed_append_queues_its_merge_on_the_recovered_base() {
    let (a, b, body) = changes::markdown_base(b"a\nb\nc\n");
    a.push(1, b"theirs\nb\nc\n").unwrap();
    let b = interrupt(&b, true);
    b.write(b"a\nb\nc\nmy extra line\n");
    a.0.server.retained.replace(Some(body));
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 2);
    assert_eq!(b.state().dirty.unwrap().base_revision, 2);
}

#[test]
fn an_append_to_the_old_note_cannot_undo_a_remote_truncation() {
    let (a, b) = pair();
    a.push(1, b"ini").unwrap();
    let b = interrupt(&b, true);
    b.write(b"initiaL plus local");
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 1);
    assert_eq!(b.state().remote.unwrap().revision, 2);
    assert!(b.state().dirty.is_none());
    assert_eq!(b.received(), b"initiaL plus local");
}

#[test]
fn another_save_during_append_verification_leaves_the_journal_intact() {
    let (a, b) = pair();
    a.push(1, b"second v2").unwrap();
    let b = interrupt(&b, false);
    b.0.upload_limit.set(u32::MAX.into());
    b.write(b"second v2 plus");
    b.0.grow_after_stat.set(true);
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 1);
    assert_eq!(b.state().remote.unwrap().revision, 2);
    assert!(b.state().dirty.is_none());
    assert_eq!(b.received(), b"an even longer save");
}

#[test]
fn read_only_replay_does_not_publish_an_append() {
    for newer in [false, true] {
        let (a, b) = pair();
        a.push(1, b"second v2").unwrap();
        let b = interrupt(&b, false);
        b.write(b"second v2 plus local");
        if newer {
            a.push(2, b"latest note").unwrap();
        }
        a.0.server.page(35, true);
        let mut queue = b.queue();
        queue.read_only = true;
        assert!(
            block_on(queue.pull(None))
                .unwrap_err()
                .contains("Pull incomplete")
        );
        assert_eq!(b.state().base.revision, 1);
        assert!(b.state().dirty.is_none());
        assert_eq!(b.received(), b"second v2 plus local");
    }
}

#[test]
fn an_unowned_create_cannot_claim_a_similar_note_after_an_interruption() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.push(0, b"initial").unwrap();
    let b = Client::new(&server);
    b.0.tables.faults.fail(Point::EntryStored, 1);
    server.page(33, true);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.state().base.revision, 0);
    let b = restart(&b);
    let before = b.state();
    b.write(b"initial but unrelated");
    server.page(33, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.state(), before);
    assert_eq!(b.received(), b"initial but unrelated");
}

#[test]
fn a_replayed_move_can_advance_without_rename_permission() {
    let (a, b) = pair();
    a.change(Some((MOVED, b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    let b = interrupt(&b, false);
    assert_eq!(b.writer().files.borrow()[MOVED], b"initial");
    a.change(Some((MOVED, b"latest")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    b.0.writes
        .update(|w| manifest::Writes { rename: false, ..w });
    a.0.server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.0.cursor.get(), 35);
    assert_eq!(b.writer().files.borrow()[MOVED], b"latest");
    assert_eq!(b.state().base.revision, 3);
}

#[test]
fn a_save_before_the_conflict_move_preserves_the_entire_appended_draft() {
    for newer in [false, true] {
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, true);
        let save = "mine\n나중에 추가한 글\n".as_bytes();
        b.write(save);
        if newer {
            a.push(2, b"latest").unwrap();
        }
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.received(), if newer { b"latest" } else { b"theirs" });
        assert_eq!(b.state().base.revision, if newer { 3 } else { 2 });
        let copy = {
            let files = b.writer().files.borrow();
            assert_eq!(files.len(), 2);
            files
                .iter()
                .find(|(_, bytes)| bytes.as_slice() == save)
                .unwrap()
                .0
                .clone()
        };
        assert!(copy.contains(" (conflict "));
        let b = restart(&b);
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        assert_eq!(b.writer().files.borrow()[&copy], save);
    }
}

#[test]
fn an_excluded_unpublished_copy_only_blocks_recovery_when_needed() {
    for (before, prefer_remote) in [(true, true), (false, true), (true, false), (false, false)] {
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        b.0.prefer_remote.set(before);
        let b = interrupt(&b, true);
        b.0.prefer_remote.set(prefer_remote);
        let journal = b.state();
        let copy = journal.conflict_path().unwrap();
        b.0.excluded.borrow_mut().push(copy.clone());
        omitted(&b, 35);
        if prefer_remote {
            assert_eq!(b.state().base.revision, 2);
            assert_eq!(b.0.cursor.get(), 35);
            assert!(b.0.markers.borrow().is_empty());
            assert_eq!(b.received(), b"theirs");
        } else {
            assert_eq!(b.state(), journal);
            assert_eq!(b.received(), b"mine");
        }
        assert!(!b.writer().files.borrow().contains_key(&copy));
    }
}

#[test]
fn changing_to_prefer_remote_never_claims_an_excluded_copy_or_a_later_save() {
    for later_save in [None, Some(b"mine plus".as_slice()), Some(b"edit")] {
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, true);
        let journal = b.state();
        let copy = journal.conflict_path().unwrap();
        if let Some(bytes) = later_save {
            b.write(bytes);
        } else {
            b.writer().files.borrow_mut().remove(PATH);
            b.write_at(&copy, b"mine");
        }
        b.0.prefer_remote.set(true);
        b.0.excluded.borrow_mut().push(copy);
        let before = b.writer().files.borrow().clone();
        omitted(&b, 35);
        assert_eq!(b.state(), journal);
        assert_eq!(*b.writer().files.borrow(), before);
    }
}

#[test]
fn an_ambiguous_conflict_source_keeps_both_the_journal_and_the_live_bytes() {
    for (save, occupied, excluded) in [
        (b"other text".as_slice(), false, false),
        (b"mine\xff", false, false),
        (b"mine plus", true, false),
        (b"mine plus", false, true),
    ] {
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, true);
        let before = b.state();
        let copy = before
            .conflict_path_for(before.remote.as_ref().unwrap())
            .unwrap();
        b.write(save);
        if occupied {
            b.write_at(&copy, b"someone else");
        }
        if excluded {
            b.0.excluded.borrow_mut().push(copy.clone());
        }
        omitted(&b, 35);
        assert_eq!(b.state(), before);
        assert_eq!(b.received(), save);
        if occupied {
            assert_eq!(b.writer().files.borrow()[&copy], b"someone else");
        }
        if excluded {
            a.push(2, b"latest").unwrap();
            a.0.server.page(36, true);
            block_on(b.queue().pull(None)).unwrap();
            assert_eq!(b.state(), before);
            assert_eq!(b.received(), save);
            assert!(!b.writer().files.borrow().contains_key(&copy));
        }
    }
}

#[test]
fn restarting_after_refresh_protects_the_destination_of_a_remote_rename() {
    for path in [PATH, MOVED, "archive/moved.txt"] {
        let renamed = path != PATH;
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, true);
        b.write(b"mine plus");
        if renamed {
            a.change(Some((path, b"theirs")));
            block_on(a.queue().push(vec![], || false)).unwrap();
        }
        b.0.tables.faults.fail(Point::EntryStored, 1);
        a.0.server.page(35, true);
        assert!(block_on(b.queue().pull(None)).is_err());
        let b = restart(&b);
        assert_eq!(b.0.markers.borrow()[0].path, path);
        assert_eq!(
            b.0.markers.borrow()[0].revision,
            if renamed { 3 } else { 2 }
        );
        assert!(b.state().dirty.unwrap().queued_block());
        assert_eq!(b.received(), b"mine plus");
        if renamed {
            b.edit_at(id(3), path, b"new file");
        }
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
        if !renamed {
            a.0.server.page(35, true);
            block_on(b.queue().pull(None)).unwrap();
            assert!(b.0.markers.borrow().is_empty());
            assert_eq!(b.received(), b"theirs");
            let files = b.writer().files.borrow();
            assert_eq!(files.len(), 2);
            assert!(files.values().any(|body| body == b"mine plus"));
        }
    }
}

#[test]
fn superseded_copy_is_adopted_once_even_when_the_head_moves_or_deletes() {
    for target in [Some(PATH), Some(MOVED), None] {
        let (a, b) = pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, false);
        let copy = b
            .writer()
            .files
            .borrow()
            .keys()
            .find(|name| name.contains("(conflict "))
            .unwrap()
            .clone();
        a.change(target.map(|name| (name, b"latest".as_slice())));
        block_on(a.queue().push(vec![], || false)).unwrap();
        omitted(&b, 35);
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.writer().files.borrow()[&copy], b"mine");
        if let Some(path) = target {
            assert_eq!(b.writer().files.borrow()[path], b"latest");
        }
        assert_eq!(
            b.writer().files.borrow().len(),
            1 + usize::from(target.is_some())
        );
        let b = restart(&b);
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(
            block_on(b.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
    }
}

#[test]
fn second_restart_between_revisions_keeps_an_already_checkpointed_head() {
    let (a, b) = pair();
    a.push(1, b"second").unwrap();
    let b = interrupt(&b, false);
    a.push(2, b"latest").unwrap();
    b.0.cursor.set(35);
    b.0.tables.faults.fail(Point::EntryStored, 1);
    a.0.server.page(35, false);
    a.0.server.page(35, true);
    assert!(block_on(b.queue().pull(None)).is_err());
    assert_eq!(b.state().base.revision, 2);
    assert_eq!(b.0.markers.borrow()[0].revision, 3);
    let b = restart(&b);
    omitted(&b, 35);
    assert_eq!(b.received(), b"latest");
    assert!(b.0.markers.borrow().is_empty());
}

#[test]
fn omitted_conflict_refresh_queues_one_copy_against_a_fresh_identity() {
    let (a, b) = pair();
    a.change(Some((MOVED, b"theirs")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    b.change(Some((MOVED, b"mine")));
    let name = b
        .state()
        .conflict_path_for(a.state().remote.as_ref().unwrap())
        .unwrap();
    let b = interrupt(&b, false);
    a.change(Some((MOVED, b"latest")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    omitted(&b, 35);
    assert_eq!(b.0.cursor.get(), 35);
    assert_eq!(b.state().base.revision, 3);
    let copy = block_on(store::local_at(&b.0.tables, &name))
        .unwrap()
        .unwrap();
    let record = b.0.tables.get(&copy.entry_id).unwrap();
    assert_ne!(copy.entry_id, id(2).to_string());
    assert_eq!(record.pending_base_revision, Some(0));
    assert_eq!(
        record.pending_hash,
        Some(digest(&FileDigest::of(b"mine").sha256))
    );
    // The incremental page omitted this revision. Check what the targeted
    // lookup actually installed before an upload can repair the journal.
    {
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert_eq!(files[MOVED], b"latest");
        assert_eq!(files[&name], b"mine");
    }
    let pushed = block_on(b.queue().push(vec![], || false)).unwrap();
    assert_eq!(pushed.mutations_pushed, 1);
    assert_eq!(b.0.server.commit.borrow()["entryId"], copy.entry_id);
}

#[test]
fn an_excluded_intermediate_move_waits_for_reinclusion() {
    let (a, b) = pair();
    a.change(Some((MOVED, b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    let b = interrupt(&b, false);
    a.change(Some(("final.md", b"initial")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    b.0.excluded.replace(vec!["archive/".into()]);
    omitted(&b, 35);
    assert_eq!(b.0.markers.borrow()[0].path, MOVED);
    assert_eq!(b.writer().files.borrow()[MOVED], b"initial");
    let b = restart(&b);
    omitted(&b, 35);
    assert_eq!(b.writer().files.borrow()["final.md"], b"initial");
    assert!(b.0.markers.borrow().is_empty());
}

#[test]
fn restoring_a_moved_source_requires_the_same_draft_at_its_old_name() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"initial")));
    b.recreate_source();
    let previous = b.state().remote.unwrap();
    a.push(1, b"second").unwrap();
    let b = interrupt(&b, true);
    let observed = b.state();
    let key = id(3).to_string();
    let draft = b.0.tables.get(&key).unwrap();
    let restore = |source_draft| {
        block_on(store::run(
            &b.0.tables,
            Op::RestoreSource {
                observed: Box::new(observed.clone()),
                previous: Box::new(previous.clone()),
                source_draft,
            },
        ))
        .unwrap()
    };
    assert!(!restore(None));
    let mut changed = draft.clone();
    changed.local_mtime = Some(100.);
    assert!(!restore(Some(Box::new(changed))));
    assert_eq!(b.state(), observed);
    assert!(restore(Some(Box::new(draft.clone()))));
    assert_eq!(b.state().remote, Some(previous));
    assert_eq!(b.0.tables.get(&key), Some(draft));
}

#[test]
fn supersession_between_capture_and_replacement_preserves_the_local_rename() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"initial")));
    a.push(1, b"second").unwrap();
    let b = interrupt(&b, true);
    let capture = format!(".trash/synch-{}-2", id(2));
    b.writer().files.borrow_mut().remove(MOVED).unwrap();
    a.push(2, b"latest").unwrap();
    b.write_at(&capture, b"changed");
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 1);
    assert!(!b.writer().files.borrow().contains_key(MOVED));
    b.write_at(&capture, b"initial");
    a.0.server.page(35, true);
    block_on(b.queue().pull(None)).unwrap();
    assert_eq!(b.writer().files.borrow()[MOVED], b"latest");
    assert!(!b.writer().files.borrow().contains_key(PATH));
    assert_eq!(b.state().dirty.unwrap().base_revision, 3);
    assert_eq!(
        block_on(b.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(b.state().base.path.as_deref(), Some(MOVED));
}

#[test]
fn superseded_install_on_a_v2_base_prices_the_unknown_size_before_reading() {
    let b = legacy::v2_replica();
    assert_eq!(b.state().local.unwrap().local_size, None);
    let a = Client::new(&b.0.server);
    a.push(0, b"original").unwrap();
    a.push(1, b"next").unwrap();
    let b = interrupt(&b, false);
    assert_eq!(b.received(), b"next");
    b.0.upload_limit.set(1024);
    a.push(2, b"latest").unwrap();
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 3);
    assert_eq!(b.received(), b"latest");
}

#[test]
fn a_larger_published_move_is_verified_before_settling_a_newer_head() {
    let (a, b) = pair();
    let contents = vec![b'x'; 128 * 1024];
    a.change(Some((MOVED, &contents)));
    block_on(a.queue().push(vec![], || false)).unwrap();
    let b = interrupt(&b, false);
    assert_eq!(b.writer().files.borrow()[MOVED], contents);
    b.0.upload_limit.set(256 * 1024);
    a.change(Some((MOVED, b"latest")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 3);
    assert_eq!(b.writer().files.borrow()[MOVED], b"latest");
}

#[test]
fn replay_pages_the_index_and_only_requests_ids_missing_from_the_listing() {
    let server = Rc::default();
    let a = Client::new(&server);
    let b = Client::new(&server);
    let mut pending = Vec::new();
    for seq in 1..=102 {
        let entry = id(1000 + seq);
        let name = format!("notes/{seq}.md");
        a.write_at(&name, b"ok");
        block_on(a.blocks().push(entry, &name, 0, FileDigest::of(b"ok"))).unwrap();
        let mut listed = serde_json::to_value(server.remote()).unwrap();
        listed["updatedSeq"] = json!(seq);
        pending.push(listed);
        let mut intent = store::Record::empty(entry.to_string()).state();
        intent.remote = a.0.tables.get(&intent.entry_id).unwrap().state().remote;
        intent.remote.as_mut().unwrap().updated_at = server.remote().updated_at;
        block_on(b.blocks().persist(None, intent.into())).unwrap();
        b.write_at(&name, b"ok");
    }
    b.0.cursor.set(101);
    server.page(102, true);
    pending.pop();
    for entries in pending.chunks(100) {
        server.pages.borrow_mut().push_back(json!({
            "targetCursor":102,"hasMore":false,"entries":entries
        }));
    }
    block_on(b.queue().pull(None)).unwrap();
    let requests = server.requests.borrow();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[1]["entryIds"].as_array().unwrap().len(), 100);
    assert_eq!(requests[2]["entryIds"], json!([id(1101)]));
    assert_eq!(server.gets.get(), 0);
    assert_eq!(b.0.cursor.get(), 102);
    for seq in 1..=102 {
        assert_eq!(
            b.0.tables
                .get(&id(1000 + seq).to_string())
                .unwrap()
                .base_revision,
            1
        );
    }
}

#[test]
fn superseding_a_detached_move_leaves_the_old_name_with_its_new_owner() {
    let alias = "notes/Private.md";
    let end = "final.md";
    for (intermediate, last, occupied) in [
        (MOVED, end, None),
        (MOVED, end, Some(MOVED)),
        (MOVED, end, Some(end)),
        (alias, end, Some(alias)),
        (MOVED, alias, None),
    ] {
        let (a, b) = pair();
        a.change(Some((intermediate, b"new")));
        block_on(a.queue().push(vec![], || false)).unwrap();

        // The first move has released its source but not installed the
        // destination yet. A separate file can already own that old name.
        let installed = b.state();
        b.writer().files.borrow_mut().remove(PATH).unwrap();
        let mut vacancy: StateInput = installed.clone().into();
        vacancy.local = None;
        vacancy.remote = a.state().remote;
        block_on(b.blocks().persist(Some(installed), vacancy)).unwrap();
        b.recreate_source();
        let draft = b.0.tables.get(&id(3).to_string()).unwrap();
        if let Some(name) = occupied {
            // On a case-insensitive vault both spellings return the same bytes.
            b.write_at(name, if name == alias { b"new" } else { b"unrelated" });
        }
        a.change(Some((last, b"latest")));
        block_on(a.queue().push(vec![], || false)).unwrap();
        a.0.server.page(35, true);
        block_on(b.queue().pull(None)).unwrap();
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), draft);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        if occupied.is_some() || last == alias {
            assert_eq!(b.state().base.revision, 1);
            assert_eq!(b.0.cursor.get(), 34);
            assert_eq!(
                b.state().remote.unwrap().path.as_deref(),
                Some(intermediate)
            );
            assert_eq!(files.len(), 1 + usize::from(occupied.is_some()));
            if let Some(name) = occupied {
                let expected = if name == alias {
                    b"new".as_slice()
                } else {
                    b"unrelated"
                };
                assert_eq!(files[name], expected);
            }
        } else {
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(b.0.cursor.get(), 35);
            assert_eq!(files.len(), 2);
            assert_eq!(files[last], b"latest");
        }
    }
}

#[test]
fn a_conflict_at_a_reused_name_recovers_the_moved_identity_and_its_copy() {
    for (before, newer, prefer_remote) in [
        (true, false, false),
        (false, false, false),
        (true, true, false),
        (false, true, false),
        (false, true, true),
    ] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"local")));
        b.recreate_source();
        b.0.prefer_remote.set(prefer_remote);
        a.push(1, b"remote").unwrap();
        let b = interrupt(&b, before);
        b.0.prefer_remote.set(prefer_remote);
        if newer {
            a.push(2, b"latest").unwrap();
        }
        omitted(&b, if newer { 35 } else { 34 });
        let state = b.state();
        assert_eq!(state.base.revision, if newer { 3 } else { 2 });
        assert_eq!(state.base.path.as_deref(), Some(PATH));
        assert_eq!(state.local.unwrap().path.as_deref(), Some(MOVED));
        assert!(state.dirty.unwrap().queued_block());
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files[MOVED], if newer { b"latest" } else { b"remote" });
        let copies = files
            .iter()
            .filter(|(name, bytes)| name.contains("(conflict ") && bytes.as_slice() == b"local")
            .count();
        assert_eq!(copies, usize::from(!prefer_remote));
        let recreated = b.0.tables.get(&id(3).to_string()).unwrap();
        assert_eq!(recreated.local_path.as_deref(), Some(PATH));
        assert!(recreated.has_pending());
    }
}

#[test]
fn a_superseding_head_after_a_conflict_move_preserves_the_unrelated_draft() {
    for changed in [false, true] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"local")));
        b.recreate_source();
        a.push(1, b"remote").unwrap();
        let b = interrupt(&b, true);
        let copy = b.state().conflict_path().unwrap();
        b.writer().files.borrow_mut().remove(MOVED).unwrap();
        b.write_at(&copy, if changed { b"other" } else { b"local" });
        a.push(2, b"latest").unwrap();
        omitted(&b, 35);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), if changed { 2 } else { 3 });
        if changed {
            assert_eq!(files[&copy], b"other");
            assert_eq!(b.state().base.revision, 1);
            assert!(!files.contains_key(MOVED));
        } else {
            assert_eq!(b.state().base.revision, 3);
            assert_eq!(files[MOVED], b"latest");
            assert!(
                files
                    .iter()
                    .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"local")
            );
        }
    }
}

#[test]
fn deleting_the_recreated_file_after_publication_does_not_redirect_recovery() {
    for newer in [false, true] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"local")));
        b.recreate_source();
        a.push(1, b"remote").unwrap();
        let b = interrupt(&b, false);
        let copy = b.state().conflict_path().unwrap();
        b.writer().files.borrow_mut().remove(PATH).unwrap();
        scan::scan(&b);
        assert!(b.0.tables.get(&id(3).to_string()).is_none());
        if newer {
            a.push(2, b"latest").unwrap();
        }
        omitted(&b, if newer { 35 } else { 34 });
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert_eq!(files[&copy], b"local");
        assert_eq!(files[MOVED], if newer { b"latest" } else { b"remote" });
        let state = b.state();
        assert_eq!(state.base.revision, if newer { 3 } else { 2 });
        assert_eq!(state.local.unwrap().path.as_deref(), Some(MOVED));
        assert!(state.dirty.unwrap().queued_block());
    }
}

#[test]
fn a_missing_draft_does_not_strand_a_captured_conflict_rollback() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"local")));
    b.recreate_source();
    a.push(1, b"remote").unwrap();
    let b = interrupt(&b, true);
    // The reverse move already captured the conflict copy. Both visible
    // paths are empty and the separate draft disappeared before restart.
    b.writer().files.borrow_mut().remove(MOVED).unwrap();
    b.writer().files.borrow_mut().remove(PATH).unwrap();
    scan::scan(&b);
    assert!(b.0.tables.get(&id(3).to_string()).is_none());
    let capture = format!(".trash/synch-{}-2", id(2));
    b.write_at(&capture, b"local");
    a.push(2, b"latest").unwrap();
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 3);
    let files = b.writer().files.borrow();
    assert_eq!(files[PATH], b"latest");
    assert!(
        files
            .iter()
            .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"local")
    );
}
#[test]
fn a_superseded_move_can_finish_while_the_old_name_belongs_to_another_draft() {
    for before in [true, false] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"initial")));
        b.recreate_source();
        let draft = b.0.tables.get(&id(3).to_string()).unwrap();
        a.change(Some(("remote.md", b"initial")));
        block_on(a.queue().push(vec![], || false)).unwrap();
        let b = interrupt(&b, before);
        a.change(Some(("remote.md", b"latest")));
        block_on(a.queue().push(vec![], || false)).unwrap();
        omitted(&b, 35);
        assert_eq!(b.0.cursor.get(), 35);
        assert_eq!(b.state().base.revision, 3);
        assert_eq!(b.state().base.path.as_deref(), Some("remote.md"));
        assert_eq!(b.writer().files.borrow()["remote.md"], b"latest");
        assert!(!b.writer().files.borrow().contains_key(MOVED));
        assert_eq!(b.received(), b"new");
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), draft);
    }
}

#[test]
fn a_superseded_delete_only_moves_the_local_edit_to_its_conflict_copy() {
    for before in [true, false] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"local")));
        b.recreate_source();
        let draft = b.0.tables.get(&id(3).to_string()).unwrap();
        super::restore::delete_with_history(&a);
        let b = interrupt(&b, before);
        a.0.server.page(34, true);
        assert_eq!(super::restore::restore_deleted(&a).1.len(), 1);
        a.0.server.restore_source.set(None);
        a.0.server.page(35, true);
        block_on(a.queue().pull(None)).unwrap();
        assert_eq!(a.state().base.revision, 3);
        a.change(None);
        block_on(a.queue().push(vec![], || false)).unwrap();
        omitted(&b, 36);
        assert_eq!(b.0.cursor.get(), 36);
        assert_eq!(b.state().base.revision, 4);
        assert!(b.state().base.deleted);
        assert_eq!(b.0.tables.get(&id(3).to_string()).unwrap(), draft);
        let files = b.writer().files.borrow();
        assert_eq!(files[PATH], b"new");
        assert_eq!(files.len(), 2);
        assert!(
            files
                .iter()
                .any(|(path, bytes)| path.contains("(conflict ") && bytes == b"local")
        );
    }
}

#[test]
fn identical_bytes_at_the_original_name_do_not_prove_a_merge_move() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"mine")));
    a.push(1, b"theirs").unwrap();
    let b = interrupt(&b, true);
    b.writer().files.borrow_mut().remove(MOVED).unwrap();
    b.write(b"mine");
    let before = b.state();
    a.change(None);
    block_on(a.queue().push(vec![], || false)).unwrap();
    omitted(&b, 35);
    assert_eq!(b.state(), before);
    assert_eq!(b.received(), b"mine");
    assert_eq!(b.writer().files.borrow().len(), 1);
}

#[test]
fn a_save_before_moving_a_renamed_conflict_keeps_both_edits_and_the_reused_name() {
    for reused in [false, true] {
        for newer in [false, true] {
            let (a, b) = pair();
            b.change(Some((MOVED, b"mine")));
            if reused {
                b.recreate_source();
            }
            a.push(1, b"theirs").unwrap();
            let b = interrupt(&b, true);
            let draft = b.0.tables.get(&id(3).to_string());
            let save = "mine\n다시 적은 글\n".as_bytes();
            b.write_at(MOVED, save);
            if newer {
                a.push(2, b"latest").unwrap();
            }
            omitted(&b, 35);
            assert_eq!(
                b.state().base.revision,
                if newer { 3 } else { 2 },
                "reused: {reused} newer: {newer}"
            );
            assert_eq!(b.0.tables.get(&id(3).to_string()), draft);
            let files = b.writer().files.borrow();
            assert_eq!(
                files[if reused { MOVED } else { PATH }],
                if newer { b"latest" } else { b"theirs" }
            );
            if reused {
                assert_eq!(files[PATH], b"new");
            }
            assert_eq!(files.len(), 2 + usize::from(reused));
            assert!(
                files
                    .iter()
                    .any(|(p, v)| p.contains(" (conflict ") && v == save)
            );
        }
    }
}

#[test]
fn moved_drafts_require_the_full_verified_prefix_and_an_unpublished_copy() {
    for (save, occupied, excluded) in [
        (b"mine plus".as_slice(), true, false),
        (b"mine plus", false, true),
        (b"others", false, false),
        (b"mine\xff", false, false),
    ] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"mine")));
        b.recreate_source();
        a.push(1, b"theirs").unwrap();
        let b = interrupt(&b, true);
        let draft = b.state();
        let copy = draft.conflict_path().unwrap();
        if occupied {
            b.write_at(&copy, b"another");
        }
        if excluded {
            b.0.excluded.borrow_mut().push(copy);
        }
        b.write_at(MOVED, save);
        let files = b.writer().files.borrow().clone();
        omitted(&b, 35);
        assert_eq!(b.state(), draft);
        assert_eq!(*b.writer().files.borrow(), files);
    }
}

#[test]
fn never_reinterpret_a_moved_replacement_as_an_append_to_the_preimage() {
    let their_note = b"mine plus all remote edits";
    for save in [
        b"mine plus".as_slice(),
        b"mine plus all remote edits and more",
        their_note,
    ] {
        let (a, b) = pair();
        b.change(Some((MOVED, b"mine")));
        b.recreate_source();
        b.0.prefer_remote.set(true);
        a.push(1, their_note).unwrap();
        let b = interrupt(&b, false);
        let journal = b.state();
        b.write_at(MOVED, save);
        omitted(&b, 35);
        if save == their_note {
            assert_eq!(b.state().base.revision, 2);
        } else {
            assert_eq!(b.state(), journal);
        }
        let files = b.writer().files.borrow();
        assert_eq!(files.len(), 2);
        assert_eq!(files[PATH], b"new");
        assert_eq!(files[MOVED], save);
    }
}

#[test]
fn a_short_append_to_a_renamed_draft_is_checked_against_the_incoming_bytes() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"mine")));
    b.recreate_source();
    a.push(1, b"a much longer remote edit").unwrap();
    let b = interrupt(&b, true);
    b.write_at(MOVED, b"mine plus");
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 2);
    let files = b.writer().files.borrow();
    assert_eq!(files.len(), 3);
    assert_eq!(files[PATH], b"new");
    assert_eq!(files[MOVED], b"a much longer remote edit");
    assert!(
        files
            .iter()
            .any(|(p, v)| p.contains(" (conflict ") && v == b"mine plus")
    );
}

#[test]
fn a_manifest_replacement_can_prove_a_short_append_to_a_moved_draft() {
    let (a, b) = pair();
    b.change(Some((MOVED, b"mine")));
    b.recreate_source();
    let remote = vec![b'a'; sync_content::v3::MAX_BLOCK + 10];
    a.push(1, &remote).unwrap();
    let b = interrupt(&b, true);
    b.write_at(MOVED, b"mine plus");
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 2);
    let files = b.writer().files.borrow();
    assert_eq!(files.len(), 3);
    assert_eq!(files[PATH], b"new");
    assert_eq!(files[MOVED], remote);
    assert!(
        files
            .iter()
            .any(|(p, v)| p.contains(" (conflict ") && v == b"mine plus")
    );
}

#[test]
fn a_superseding_extension_change_preserves_the_original_markdown_append() {
    let (a, b) = pair();
    b.edit(b"mine");
    a.push(1, b"theirs").unwrap();
    let b = interrupt(&b, true);
    b.write(b"mine plus");
    a.change(Some(("later.txt", b"latest")));
    block_on(a.queue().push(vec![], || false)).unwrap();
    omitted(&b, 35);
    assert_eq!(b.state().base.revision, 3);
    let files = b.writer().files.borrow();
    assert_eq!(files.len(), 2);
    assert_eq!(files["later.txt"], b"latest");
    assert!(
        files
            .iter()
            .any(|(p, v)| p.contains(" (conflict ") && v == b"mine plus")
    );
}

#[test]
fn an_interrupted_small_download_can_recover_one_large_save_within_the_snapshot_limit() {
    for size in [3 * 1024 * 1024, sync_content::v3::MAX_BLOCK] {
        let (a, b) = pair();
        a.push(1, b"installed").unwrap();
        let b = interrupt(&b, false);
        let mut save = b"installed\n".to_vec();
        save.resize(size, b'x');
        b.write(&save);
        let before = b.state();
        let gets = a.0.server.gets.get();
        b.0.upload_limit.set(size as u64 - 1);
        omitted(&b, 35);
        assert_eq!(b.state(), before);
        assert_eq!(b.received(), save);

        b.0.upload_limit.set(size as u64);
        omitted(&b, 35);
        let state = b.state();
        assert_eq!(state.base.revision, 2, "save length {size}");
        assert_eq!(
            state.local.unwrap().hash,
            Some(digest(&FileDigest::of(&save).sha256))
        );
        assert!(state.dirty.unwrap().queued_block());
        assert_eq!(b.received(), save);
        assert_eq!(a.0.server.gets.get(), gets);
        for count in [1, 0] {
            assert_eq!(
                block_on(b.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                count
            );
        }
        assert_eq!(b.received(), save);
    }
}
