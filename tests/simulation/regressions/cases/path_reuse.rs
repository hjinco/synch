use super::conflict_path;
use sync_simulation_harness::{Fault, World};
use sync_simulation_host::Result;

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
        let local = world.files(0);
        assert_eq!(local["moved.md"], b"local");
        assert_eq!(local.contains_key("note.md"), reuse);
        if reuse {
            assert_eq!(local["note.md"], b"unrelated");
        }
        world.push(0)?;
        world.pull_all()?;
        let mut expected = vec![("moved.md", b"local".as_slice())];
        if reuse {
            expected.push(("note.md", b"unrelated"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids["moved.md"], initial["note.md"]);
        if reuse {
            assert_ne!(ids["note.md"], initial["note.md"]);
        }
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
fn a_save_after_reversing_an_unconfirmed_rename_survives_restart() -> Result<()> {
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
            if edited {
                let copy = super::conflict_path(&world)?;
                let ids = world.expect_files(&[("temp.md", b"changed"), (&copy, b"last save")])?;
                assert_eq!(ids["temp.md"], initial["note.md"]);
                world.expect_stable()?;
                continue;
            }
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
    world.sync_once(0)?;
    assert_eq!(world.cursor(), committed);
    world.pull_all()?;
    world.expect_files(&[("first.md", b"first"), ("second.md", b"second")])?;
    world.expect_stable()?;
    Ok(())
}

fn undo_unconfirmed_move() -> Result<(World, String)> {
    let mut world = World::pair()?;
    let original = world.seed(&[("note.md", b"before\n")])?["note.md"].clone();
    world.rename(0, "note.md", "temp.md")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.rename_with_pending_upload(0, "temp.md", "note.md")?;
    world.write(0, "note.md", b"local\n")?;
    Ok((world, original))
}

#[test]
fn a_new_file_at_the_undone_destination_cannot_take_the_moved_history() -> Result<()> {
    for moved in [false, true] {
        for restart in [false, true] {
            let (mut world, original) = undo_unconfirmed_move()?;
            if moved {
                world.rename_unnoticed(0, "note.md", "other.md")?;
            } else {
                world.delete_unnoticed(0, "note.md")?;
            }
            world.write(0, "note.md", b"independent")?;
            world.write(0, "note.md", b"revised independent")?;
            if restart {
                world.reopen(0)?;
            }
            world.sync_in_order(0, 1)?;
            let mut expected = vec![("note.md", b"revised independent".as_slice())];
            if moved {
                expected.push(("other.md", b"local\n"));
            }
            let ids = world.expect_files(&expected)?;
            assert_ne!(ids["note.md"], original, "moved={moved}, restart={restart}");
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn another_rename_on_a_peer_cannot_move_an_independent_replacement() -> Result<()> {
    let (mut world, original) = undo_unconfirmed_move()?;
    world.rename_unnoticed(0, "note.md", "other.md")?;
    world.write(0, "note.md", b"new")?;
    world.write(0, "note.md", b"revised")?;
    world.pull(1)?;
    world.rename(1, "temp.md", "remote.md")?;
    world.push(1)?;
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[
        ("note.md", b"revised"),
        ("other.md", b"local\n"),
        ("remote.md", b"before\n"),
    ])?;
    assert_eq!(ids["remote.md"], original);
    assert_ne!(ids["note.md"], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn undoing_a_rename_does_not_require_a_second_sync_after_a_remote_edit() -> Result<()> {
    for reuse in [false, true] {
        let (mut world, original) = undo_unconfirmed_move()?;
        if reuse {
            world.write(0, "temp.md", b"unrelated")?;
        }
        world.pull(1)?;
        world.write(1, "temp.md", b"remote\n")?;
        world.push(1)?;
        world.sync_in_order(0, 1)?;

        let copy = conflict_path(&world)?;
        let remote = if reuse { "note.md" } else { "temp.md" };
        let mut expected = vec![(remote, b"remote\n".as_slice()), (&copy, b"local\n")];
        if reuse {
            expected.push(("temp.md", b"unrelated"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids[remote], original);
        assert_ne!(ids[&copy], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_remote_move_or_delete_can_follow_an_undone_rename_in_one_sync() -> Result<()> {
    for deleted in [false, true] {
        let (mut world, original) = undo_unconfirmed_move()?;
        world.pull(1)?;
        if deleted {
            world.delete(1, "temp.md")?;
        } else {
            world.rename(1, "temp.md", "remote.md")?;
        }
        world.push(1)?;
        world.reopen(0)?;
        world.sync_in_order(0, 1)?;
        if deleted {
            let copy = conflict_path(&world)?;
            let ids = world.expect_files(&[(&copy, b"local\n")])?;
            assert_ne!(ids[&copy], original);
        } else {
            let ids = world.expect_files(&[("remote.md", b"local\n")])?;
            assert_eq!(ids["remote.md"], original);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn recreating_the_undone_name_with_identical_bytes_starts_new_history() -> Result<()> {
    for from_excluded in [false, true] {
        let (mut world, original) = undo_unconfirmed_move()?;
        world.delete_unnoticed(0, "note.md")?;
        if from_excluded {
            world.write_unnoticed(0, ".private/draft.md", b"before\n");
            world.rename(0, ".private/draft.md", "note.md")?;
        } else {
            world.write(0, "note.md", b"before\n")?;
        }
        world.reopen(0)?;
        world.sync_in_order(0, 1)?;
        let ids = world.expect_files(&[("note.md", b"before\n")])?;
        assert_ne!(ids["note.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn moving_a_different_note_onto_an_undone_rename_keeps_its_own_history() -> Result<()> {
    for published in [false, true] {
        for save in [false, true] {
            for restart in [false, true] {
                let mut world = World::pair()?;
                let mut initial = vec![("note.md", b"first".as_slice())];
                if published {
                    initial.push(("other.md", b"other"));
                }
                let ids = world.seed(&initial)?;
                world.rename(0, "note.md", "temp.md")?;
                world.interrupt(0, Fault::AfterCommit)?;
                world.rename_with_pending_upload(0, "temp.md", "note.md")?;
                world.write(0, "note.md", b"local")?;
                if !published {
                    world.write(0, "other.md", b"other")?;
                }
                world.delete_unnoticed(0, "note.md")?;
                world.rename(0, "other.md", "note.md")?;
                let bytes = if save {
                    world.write(0, "note.md", b"edited other")?;
                    b"edited other".as_slice()
                } else {
                    b"other"
                };
                if restart {
                    world.reopen(0)?;
                }
                world.sync_in_order(0, 1)?;
                let after = world.expect_files(&[("note.md", bytes)])?;
                assert_ne!(
                    after["note.md"], ids["note.md"],
                    "published={published} save={save} restart={restart}"
                );
                if published {
                    assert_eq!(
                        after["note.md"], ids["other.md"],
                        "save={save} restart={restart}"
                    );
                }
                world.expect_stable()?;
            }
        }
    }
    Ok(())
}

#[test]
fn offline_rename_and_path_reuse_reach_a_device_that_missed_the_move() -> Result<()> {
    let mut world = World::pair_with_other_files()?;
    let offline = world.join()?;
    let path = "private-note.bin";
    let original = world.seed(&[(path, b"original")])?;
    world.rename(0, path, "archive.bin")?;
    world.push(0)?;
    world.pull(1)?;
    world.write(1, path, b"replacement")?;
    world.push(1)?;
    world.write(offline, "offline.md", b"offline")?;
    world.sync_sequence(&[offline, 0, 1])?;

    let ids = world.expect_files(&[
        (path, b"replacement"),
        ("archive.bin", b"original"),
        ("offline.md", b"offline"),
    ])?;
    assert_eq!(ids["archive.bin"], original[path]);
    assert_ne!(ids[path], original[path]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_replacement_arrives_before_the_move_that_freed_its_name() -> Result<()> {
    for across_pages in [false, true] {
        let mut world = World::pair_with_other_files()?;
        let path = "original.bin";
        let moved = "archive.bin";
        let original = world.seed(&[(path, b"original")])?;
        world.rename(0, path, moved)?;
        world.push(0)?;
        world.write(0, path, b"replacement")?;
        world.push(0)?;
        let mut expected = std::collections::BTreeMap::from([
            (path.to_owned(), b"replacement".to_vec()),
            (moved.to_owned(), b"edited after rename".to_vec()),
        ]);
        if across_pages {
            for i in 0..100 {
                let name = format!("notes/{i}.md");
                world.write(0, &name, b"note")?;
                expected.insert(name, b"note".to_vec());
            }
            world.push(0)?;
        }
        // The latest-state listing now omits the intermediate rename.
        world.write(0, moved, b"edited after rename")?;
        world.push(0)?;
        let before = world.writes();
        world.pull(1)?;
        let ids = world.expect_snapshot(&expected)?;
        assert_eq!(ids[moved], original[path]);
        assert_ne!(ids[path], original[path]);
        assert_eq!(world.writes(), before);
        world.expect_stable()?;
    }
    Ok(())
}
