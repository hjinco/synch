//! Recovery contracts expressed as edits, I/O interruptions and replica state.
//! These run without the random scenario generator or a recorded poll order.
use std::collections::BTreeMap;
use sync_simulation_harness::{Fault, Request, Transfer, TransferEdit, UploadStage, World};
use sync_simulation_host::Result;

const NOTE: &str = "note.md";
const MOVED: &str = "archive/note.md";

fn published() -> Result<(World, String)> {
    let world = World::pair()?;
    let id = world.seed(&[(NOTE, b"initial\n")])?[NOTE].clone();
    Ok((world, id))
}

#[test]
fn a_newer_download_supersedes_an_interrupted_installation() -> Result<()> {
    for fault in [Fault::NetworkError, Fault::WriteError, Fault::AfterWrite] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"intermediate\n")?;
        world.push(0)?;
        world.interrupt(1, fault)?;
        world.write(0, NOTE, b"latest\n")?;
        world.push(0)?;
        world.reopen(1)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(&[(NOTE, b"latest\n")])?[NOTE], id);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn offline_rename_survives_a_lost_notification_and_a_later_save() -> Result<()> {
    for restart_before_scan in [true, false] {
        let (mut world, id) = published()?;
        world.rename_unnoticed(0, NOTE, MOVED)?;
        if restart_before_scan {
            world.reopen(0)?;
        }
        // Let sync observe the unchanged bytes at the new name before editing.
        world.scan(0)?;
        world.write(0, MOVED, b"final edit\n")?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(&[(MOVED, b"final edit\n")])?[MOVED], id);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn deleting_or_moving_a_file_after_a_lost_receipt_survives_restart() -> Result<()> {
    for delete in [true, false] {
        let (mut world, id) = published()?;
        world.rename(0, NOTE, "temporary.md")?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.rename_with_pending_upload(0, "temporary.md", MOVED)?;
        if delete {
            world.delete(0, MOVED)?;
        }
        world.reopen(0)?;
        world.scan(0)?;
        world.settle_edits(0)?;
        world.pull_all()?;
        if delete {
            world.expect_files(&[])?;
        } else {
            assert_eq!(world.expect_files(&[(MOVED, b"initial\n")])?[MOVED], id);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_offline_replacement_cannot_take_the_history_of_a_dispatched_move() -> Result<()> {
    for cut in [UploadStage::Upload, UploadStage::Commit] {
        let (mut world, id) = published()?;
        world.rename(0, NOTE, MOVED)?;
        world.write(0, MOVED, b"edited\n")?;
        world.cancel_upload(0, cut)?;
        world.reopen(0)?;
        world.write(0, NOTE, b"replacement\n")?;
        world.scan(0)?;
        world.settle_edits(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(NOTE, b"replacement\n"), (MOVED, b"edited\n")])?;
        assert_eq!(ids[MOVED], id);
        assert_ne!(ids[NOTE], id);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn the_last_save_wins_when_an_interrupted_upload_is_reopened() -> Result<()> {
    for cut in [
        UploadStage::Reading,
        UploadStage::Upload,
        UploadStage::Commit,
    ] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"first save")?;
        world.cancel_upload(0, cut)?;
        world.reopen(0)?;
        world.write_unnoticed(0, NOTE, b"last, longer save");
        world.scan(0)?;
        world.settle_edits(0)?;
        world.pull_all()?;
        assert_eq!(
            world.expect_files(&[(NOTE, b"last, longer save")])?[NOTE],
            id
        );
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_append_after_an_interrupted_download_survives_later_remote_edits() -> Result<()> {
    let (mut world, id) = published()?;
    let installed = b"initial\nfrom server\n";
    world.write(0, NOTE, installed)?;
    world.push(0)?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[NOTE], installed);
    world.write_unnoticed(1, NOTE, &[installed.as_slice(), b"offline\n"].concat());
    // Several rapid updates can share one history interval.
    for suffix in [b"draft\n".as_slice(), b"later\n", b"final\n"] {
        world.write(0, NOTE, [installed.as_slice(), suffix].concat())?;
        world.push(0)?;
    }
    world.reopen(1)?;
    world.pull(1)?;
    world.push(1)?;
    world.pull_all()?;
    let files = world.files(1);
    assert!(files.len() <= 2);
    for bytes in files.values() {
        assert!(bytes.starts_with(installed));
    }
    for line in ["offline", "final"] {
        assert_eq!(
            files
                .values()
                .flat_map(|bytes| std::str::from_utf8(bytes).unwrap().lines())
                .filter(|&l| l == line)
                .count(),
            1
        );
    }
    // Either a clean merge or a conflict copy can retain both appends.
    assert_eq!(world.expect_snapshot(&files)?[NOTE], id);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn saving_a_moved_replacement_after_restart_keeps_both_edits() -> Result<()> {
    // A restart interrupts conflict publication. The next save lands
    // before the installation and the conflict copy have durable IDs.
    const MOVED: &str = "new/one.md";
    const MINE: &[u8] = b"mine\nmiddle\nlast\n";
    let mut world = World::replicas(4)?;
    let original = world.seed(&[(NOTE, b"first\nmiddle\nlast\n")])?;
    world.write(0, NOTE, b"remote\nmiddle\nlast\n")?;
    world.write(1, NOTE, MINE)?;
    for peer in 0..2 {
        world.rename(peer, NOTE, MOVED)?;
    }
    world.reopen(1)?;
    world.push(0)?;

    world.cancel_after_install(1, MOVED)?;
    assert_eq!(world.files(1)[MOVED], b"remote\nmiddle\nlast\n");
    world.reopen(1)?;
    let saved = b"remote\nmiddle\nlast\nthird save\n";
    world.write_unnoticed(1, MOVED, saved);
    world.pull(1)?;
    world.push(1)?;
    world.pull_all()?;
    let copy = world
        .files(0)
        .into_keys()
        .find(|p| p != MOVED && p.ends_with(".md"))
        .ok_or("missing conflict copy")?;
    let ids = world.expect_files(&[(MOVED, saved), (&copy, MINE)])?;
    assert_eq!(ids[MOVED], original[NOTE]);
    assert_ne!(ids[&copy], original[NOTE]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_download_retry_does_not_publish_an_unsent_local_note() -> Result<()> {
    for failure in [Fault::NetworkError, Fault::WriteError] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"new version")?;
        world.push(0)?;
        let revision = world.cursor();
        world.write(1, "draft.md", b"unsent")?;
        world.interrupt(1, failure)?;
        assert_eq!(world.files(1)[NOTE], b"initial\n");
        world.retry(1)?;
        assert_eq!(world.files(1)[NOTE], b"new version");
        assert_eq!(world.files(1)["draft.md"], b"unsent");
        assert_eq!(world.cursor(), revision);
        let fresh = world.join()?;
        world.pull(fresh)?;
        assert_eq!(
            world.verify_store(fresh)?,
            BTreeMap::from([(NOTE.into(), id)])
        );
        assert!(world.retry(1).is_err());
    }
    Ok(())
}

#[test]
fn an_upload_retries_the_queued_save_without_a_second_watcher_event() -> Result<()> {
    let (mut world, id) = published()?;
    world.write(0, NOTE, b"edited")?;
    let before = world.cursor();
    for request in [Request::Push, Request::Retry] {
        world.interrupt_on(0, request, Fault::NetworkError, 0)?;
        assert_eq!(world.cursor(), before);
    }
    world.retry(0)?;
    assert_eq!(world.cursor(), before + 1);
    world.pull(1)?;
    assert_eq!(world.expect_files(&[(NOTE, b"edited")])?[NOTE], id);
    assert!(world.retry(0).is_err());
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_move_interrupted_after_publication_can_resume_on_reopen() -> Result<()> {
    for delete in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("a.md", b"initial")])?;
        if delete {
            world.delete(0, "a.md")?;
        } else {
            world.rename(0, "a.md", "b.md")?;
        }
        world.push(0)?;
        world.interrupt(1, Fault::WriteError)?;
        assert_eq!(world.files(1)["a.md"], b"initial");
        world.interrupt(1, Fault::AfterWrite)?;
        assert_eq!(world.files(0), world.files(1));
        world.pull_all()?;
        if delete {
            world.expect_files(&[])?;
        } else {
            assert_eq!(
                world.expect_files(&[("b.md", b"initial")])?["b.md"],
                ids["a.md"]
            );
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_append_after_an_interrupted_install_is_published_once() -> Result<()> {
    let (mut world, id) = published()?;
    world.write(0, NOTE, b"second v2")?;
    world.push(0)?;
    let before = world.cursor();
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[NOTE], b"second v2");
    let saved = "second v2\n추가 내용\n".as_bytes();
    world.write_unnoticed(1, NOTE, saved);
    world.pull(1)?;
    assert_eq!(world.files(1)[NOTE], saved);
    world.push(1)?;
    world.pull_all()?;
    assert_eq!(world.expect_files(&[(NOTE, saved)])?[NOTE], id);
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_newer_edit_follows_an_interrupted_rename_without_republishing_the_move() -> Result<()> {
    let (mut world, id) = published()?;
    world.rename(0, NOTE, MOVED)?;
    world.push(0)?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[MOVED], b"initial\n");
    world.write(0, MOVED, b"latest")?;
    world.push(0)?;
    let before = world.writes();
    world.pull_all()?;
    assert_eq!(world.expect_files(&[(MOVED, b"latest")])?[MOVED], id);
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_missed_remote_move_and_deletion_cannot_remove_a_local_file_at_the_destination() -> Result<()> {
    let (mut world, id) = published()?;
    world.rename(0, NOTE, MOVED)?;
    world.push(0)?;
    world.delete(0, MOVED)?;
    world.push(0)?;
    world.write_unnoticed(1, MOVED, b"unrelated");
    world.scan(1)?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[MOVED], b"unrelated");
    assert!(!world.files(1).contains_key(NOTE));
    world.sync_in_order(1, 0)?;
    let ids = world.expect_files(&[(MOVED, b"unrelated")])?;
    assert_ne!(ids[MOVED], id);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_shorter_remote_note_cannot_claim_an_ambiguous_append_after_interruption() -> Result<()> {
    for fault in [Fault::WriteError, Fault::AfterWrite] {
        let (mut world, _) = published()?;
        world.write(0, NOTE, b"ini")?;
        world.push(0)?;
        let before = world.writes();
        world.interrupt(1, fault)?;
        let prior = if fault == Fault::AfterWrite {
            b"ini".as_slice()
        } else {
            b"initial\n"
        };
        assert_eq!(world.files(1)[NOTE], prior);

        // Either version could be the source of these bytes. Neither
        // device may overwrite the other while that remains unresolved.
        let saved = b"initiaL plus local";
        world.write_unnoticed(1, NOTE, saved);
        world.pull(1)?;
        world.push(1)?;
        assert_eq!(world.files(1)[NOTE], saved);
        assert_eq!(world.files(0)[NOTE], b"ini");
        assert_eq!(world.writes(), before);
    }
    Ok(())
}

#[test]
fn lost_ack_and_interrupted_download_preserve_three_offline_versions() -> Result<()> {
    let mut world = World::replicas(3)?;
    let original = world.seed(&[(NOTE, b"base")])?;
    world.write(0, NOTE, b"first")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.during_transfer(1, Transfer::Download, TransferEdit::Reopen)?;
    assert_eq!(world.files(1)[NOTE], b"base");
    world.write_unnoticed(1, NOTE, b"second");
    world.reopen(1)?;
    world.write(2, NOTE, b"third")?;
    world.interrupt_on(2, Request::Push, Fault::NetworkError, 0)?;
    assert_eq!(world.files(1)[NOTE], b"second");
    assert_eq!(world.files(2)[NOTE], b"third");
    assert_eq!(world.cursor(), 2);

    // Capture each author's copy before the other editor reconnects.
    let mut expected = BTreeMap::from([(NOTE.to_owned(), b"first".to_vec())]);
    let mut copies = Vec::new();
    for (peer, bytes, name) in [
        (2, b"third".as_slice(), "third.md"),
        (1, b"second", "second.md"),
    ] {
        world.sync_once(peer)?;
        let files = world.files(peer);
        let copy = files
            .keys()
            .find(|p| {
                p.starts_with("note (conflict ")
                    && p.ends_with(").md")
                    && !expected.contains_key(*p)
            })
            .ok_or("missing new conflict copy")?
            .clone();
        expected.insert(copy.clone(), bytes.to_vec());
        assert_eq!(files, expected);
        copies.push((peer, copy, name));
    }
    world.sync_once(0)?;
    world.pull_all()?;
    let ids = world.expect_snapshot(&expected)?;
    assert_eq!(ids[NOTE], original[NOTE]);
    assert_eq!(world.cursor(), 4);
    for (peer, copy, name) in &copies {
        world.rename(*peer, copy, name)?;
    }
    world.sync_in_order(1, 2)?;
    let renamed = world.expect_files(&[
        (NOTE, b"first"),
        ("second.md", b"second"),
        ("third.md", b"third"),
    ])?;
    for (_, copy, name) in copies {
        assert_eq!(renamed[name], ids[&copy]);
    }
    assert_eq!(renamed[NOTE], original[NOTE]);
    world.expect_stable()?;
    Ok(())
}
