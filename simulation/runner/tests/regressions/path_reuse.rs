use sync_simulation_host::{
    Result,
    harness::{Fault, World},
};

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
        let ids = world.expect_files(&[("temp.md", bytes), ("note.md", b"newer")])?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        assert_ne!(ids["note.md"], initial["note.md"]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_remote_rename_round_trip_does_not_undo_a_local_move_with_edits() -> Result<()> {
    for reuse in [true, false] {
        let mut world = World::pair()?;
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
        let mut expected = vec![("moved.md", b"local".as_slice())];
        if reuse {
            expected.push(("note.md", b"unrelated"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids["moved.md"], initial["note.md"]);
        world.expect_stable()?;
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
        let ids = world.expect_files(&[("temp.md", b"later"), ("note.md", b"unrelated")])?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        assert_ne!(ids["note.md"], initial["note.md"]);
        world.expect_stable()?;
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
        // The move never reached the server. Deleting its destination
        // leaves the replacement as an edit to the original note.
        assert_eq!(world.expect_files(&[("note.md", b"replacement")])?, initial);
        world.expect_stable()?;
    }
    Ok(())
}

// Only the generated conflict name comes from disk. Each test supplies
// the expected bytes and every other path independently.
fn conflict_path(world: &World) -> Result<String> {
    world
        .files(0)
        .into_keys()
        .find(|path| path.contains("(conflict "))
        .ok_or_else(|| "missing conflict copy".into())
}

#[test]
fn a_remote_save_conflicts_with_the_replacement_of_an_unsent_deletion() -> Result<()> {
    let mut world = World::pair()?;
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
    let conflict = conflict_path(&world)?;
    let ids = world.expect_files(&[("note.md", b"remote\n"), (&conflict, b"replacement\n")])?;
    assert_eq!(ids["note.md"], initial["note.md"]);
    world.expect_stable()?;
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
        let conflict = conflict_path(&world)?;
        let ids = world.expect_files(&[
            ("note.md", b"unrelated\n"),
            ("temp.md", if newer { b"latest\n" } else { b"remote\n" }),
            (&conflict, b"local\n"),
        ])?;
        assert_eq!(ids["temp.md"], initial["note.md"]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_save_after_reversing_an_unconfirmed_rename_waits_for_its_receipt() -> Result<()> {
    for edited in [false, true] {
        for restart in [false, true] {
            let mut world = World::pair()?;
            let initial = world.seed(&[("note.md", b"initial")])?;
            world.rename(0, "note.md", "temp.md")?;
            if edited {
                world.write(0, "temp.md", b"changed")?;
            }
            world.interrupt(0, Fault::AfterCommit)?;
            let committed = world.cursor();
            world.rename_with_pending_upload(0, "temp.md", "note.md")?;
            world.write(0, "note.md", b"last save")?;
            assert_eq!(world.cursor(), committed);
            if restart {
                world.reopen(0)?;
            }
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(
                world.expect_files(&[("note.md", b"last save")])?,
                initial,
                "edited={edited}, restart={restart}"
            );
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn reusing_the_temporary_name_after_undo_keeps_the_new_file_separate() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("note.md", b"before")])?;
    world.rename(0, "note.md", "temp.md")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.rename_with_pending_upload(0, "temp.md", "note.md")?;
    world.write(0, "note.md", b"after")?;
    world.write_unnoticed(0, "temp.md", b"before");
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;

    let ids = world.expect_files(&[("note.md", b"after"), ("temp.md", b"before")])?;
    assert_eq!(ids["note.md"], original["note.md"]);
    assert_ne!(ids["temp.md"], original["note.md"]);
    world.expect_stable()?;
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
    world.expect_files(&[("first.md", b"first"), ("second.md", b"second")])?;
    world.expect_stable()?;
    Ok(())
}
