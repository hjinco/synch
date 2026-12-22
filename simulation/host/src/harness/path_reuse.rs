use super::*;

#[test]
fn reusing_the_old_name_before_dispatch_keeps_both_files_and_the_moved_identity() -> Result<()> {
    for (bytes, interrupt) in [
        (b"initial".as_slice(), false),
        (b"changed", false),
        (b"initial", true),
        (b"changed", true),
    ] {
        let mut world = World::pair()?;
        let initial = world.seed(&[("note.md", b"initial")])?;
        world.rename(0, "note.md", "temp.md")?;
        if bytes != b"initial" {
            world.write(0, "temp.md", bytes)?;
        }
        world.write(0, "note.md", b"new")?;
        world.scan(0)?;
        world.write(0, "note.md", b"newer")?;
        if interrupt {
            world.interrupt(0, Fault::AfterCommit)?;
            world.pull(0)?;
        }
        world.push(0)?;
        world.pull_all()?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        assert_ne!(ids["note.md"], initial["note.md"]);
        assert_eq!(world.files(0)["temp.md"], bytes);
        assert_eq!(world.files(0)["note.md"], b"newer");
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(world.files(1), world.files(0));
    }
    Ok(())
}

#[test]
fn a_remote_rename_round_trip_does_not_undo_a_local_move_with_edits() -> Result<()> {
    for reuse in [true, false] {
        let world = World::pair()?;
        let initial = world.seed(&[("note.md", b"initial")])?;
        world.rename(0, "note.md", "moved.md")?;
        world.write(0, "moved.md", b"local")?;
        if reuse {
            world.write(0, "note.md", b"unrelated")?;
            world.scan(0)?;
        }
        world.rename(1, "note.md", "temporary.md")?;
        world.push(1)?;
        world.rename(1, "temporary.md", "note.md")?;
        world.push(1)?;
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        let files = world.files(0);
        assert_eq!(
            files.get("moved.md").map(Vec::as_slice),
            Some(b"local".as_slice())
        );
        assert_eq!(
            files.get("note.md").map(Vec::as_slice),
            reuse.then_some(b"unrelated".as_slice())
        );
        let ids = world.verify_store(0)?;
        assert_eq!(ids["moved.md"], initial["note.md"]);
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(files, world.files(1));
    }
    Ok(())
}

#[test]
fn a_later_remote_edit_follows_a_move_even_if_its_old_name_was_reused() -> Result<()> {
    for fault in [None, Some(Fault::AfterCommit), Some(Fault::AfterWrite)] {
        let mut world = World::pair()?;
        let initial = world.seed(&[("note.md", b"initial")])?;
        world.rename(0, "note.md", "temp.md")?;
        world.write(0, "note.md", b"unrelated")?;
        world.scan(0)?;
        let path = if fault == Some(Fault::AfterCommit) {
            world.interrupt(0, Fault::AfterCommit)?;
            world.pull(1)?;
            "temp.md"
        } else {
            "note.md"
        };
        if fault == Some(Fault::AfterWrite) {
            world.write(1, path, b"interrupted")?;
            world.push(1)?;
            world.interrupt(0, Fault::AfterWrite)?;
        }
        world.write(1, path, b"later")?;
        world.push(1)?;
        world.pull(0)?;
        assert_eq!(world.files(0)["note.md"], b"unrelated");
        assert_eq!(world.files(0)["temp.md"], b"later");
        world.push(0)?;
        world.pull_all()?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        assert_ne!(ids["note.md"], initial["note.md"]);
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(world.files(1), world.files(0));
    }
    Ok(())
}

#[test]
fn deleting_a_moved_file_does_not_block_a_new_file_at_the_old_name() -> Result<()> {
    for rescan in [false, true] {
        let mut world = World::pair()?;
        let initial = world.seed(&[("note.md", b"initial")])?;
        world.rename(0, "note.md", "moved.md")?;
        world.write(0, "note.md", b"replacement")?;
        world.scan(0)?;
        world.delete(0, "moved.md")?;
        if rescan {
            world.reopen(0)?;
            world.scan(0)?;
        }
        world.push(0)?;
        world.pull_all()?;
        let files = world.files(0);
        assert_eq!(files.len(), 1);
        assert_eq!(files["note.md"], b"replacement");
        assert_eq!(world.files(1), files);
        assert_eq!(world.verify_store(0)?, initial);
        assert_eq!(world.verify_store(1)?, initial);
    }
    Ok(())
}

#[test]
fn a_remote_save_conflicts_with_the_replacement_of_an_unsent_deletion() -> Result<()> {
    let world = World::pair()?;
    let initial = world.seed(&[("note.md", b"initial\n")])?;
    world.rename(0, "note.md", "moved.md")?;
    world.write(0, "note.md", b"replacement\n")?;
    world.scan(0)?;
    world.delete(0, "moved.md")?;
    world.write(1, "note.md", b"remote\n")?;
    world.push(1)?;
    world.pull(0)?;
    world.push(0)?;
    world.pull_all()?;
    let files = world.files(0);
    assert_eq!(files["note.md"], b"remote\n");
    assert_eq!(files.len(), 2);
    assert!(
        files
            .iter()
            .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"replacement\n")
    );
    assert_eq!(world.files(1), files);
    let ids = world.verify_store(0)?;
    assert_eq!(ids["note.md"], initial["note.md"]);
    assert_eq!(world.verify_store(1)?, ids);
    Ok(())
}

#[test]
fn a_conflicting_edit_cannot_overwrite_a_new_file_at_the_original_name() -> Result<()> {
    for (interrupt, newer) in [(false, false), (true, false), (true, true)] {
        let mut world = World::pair()?;
        let initial = world.seed(&[("note.md", b"initial\n")])?;
        world.rename(0, "note.md", "temp.md")?;
        world.write(0, "temp.md", b"local\n")?;
        world.write(0, "note.md", b"unrelated\n")?;
        world.scan(0)?;
        world.write(1, "note.md", b"remote\n")?;
        world.push(1)?;
        if interrupt {
            world.interrupt(0, Fault::AfterWrite)?;
        }
        if newer {
            world.write(1, "note.md", b"latest\n")?;
            world.push(1)?;
        }
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        let files = world.files(0);
        assert_eq!(files["note.md"], b"unrelated\n");
        assert_eq!(
            files["temp.md"],
            if newer { b"latest\n" } else { b"remote\n" }
        );
        assert_eq!(files.len(), 3);
        assert!(
            files
                .iter()
                .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"local\n")
        );
        let ids = world.verify_store(0)?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(files, world.files(1));
    }
    Ok(())
}

#[test]
fn a_save_after_reversing_an_unconfirmed_rename_waits_for_its_receipt() -> Result<()> {
    for bytes in [b"initial".as_slice(), b"changed"] {
        let mut world = World::pair()?;
        world.seed(&[("note.md", b"initial")])?;
        world.rename(0, "note.md", "temp.md")?;
        if bytes != b"initial" {
            world.write(0, "temp.md", bytes)?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        let committed = world.cursor();
        world.rename_with_pending_upload(0, "temp.md", "note.md")?;
        world.write(0, "note.md", b"last save")?;
        assert_eq!(world.cursor(), committed);
        world.push(0)?;
        world.pull_all()?;
        for peer in 0..2 {
            assert_eq!(world.files(peer).len(), 1);
            assert_eq!(world.files(peer)["note.md"], b"last save");
        }
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}

#[test]
fn lost_acknowledgement_cannot_roll_back_a_later_commit() -> Result<()> {
    let mut world = World::pair()?;
    world.write(0, "first.md", b"first")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.write(1, "second.md", b"second")?;
    world.push(1)?;
    let committed = world.cursor();
    world.push(0)?;
    assert_eq!(world.cursor(), committed);
    world.pull_all()?;
    assert_eq!(
        world.files(0),
        BTreeMap::from([
            ("first.md".into(), b"first".to_vec()),
            ("second.md".into(), b"second".to_vec()),
        ])
    );
    assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    Ok(())
}
