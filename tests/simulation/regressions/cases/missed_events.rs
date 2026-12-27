use sync_simulation_harness::{Fault, World};
use sync_simulation_host::Result;

#[test]
fn a_chain_of_moves_can_cross_a_missed_intermediate_rename() -> Result<()> {
    for (interrupted, duplicate) in [(false, true), (true, true), (false, false), (true, false)] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"original")])?["note.md"].clone();
        if interrupted {
            world.rename(0, "note.md", "first.md")?;
            world.interrupt(0, Fault::AfterCommit)?;
            world.rename_with_pending_upload(0, "first.md", "second.md")?;
        } else {
            // A crash can drop the watcher after the filesystem move.
            world.rename_unnoticed(0, "note.md", "second.md")?;
        }
        world.rename(0, "second.md", "final.md")?;
        if duplicate {
            if interrupted {
                world.scan(0)?;
            }
            world.write(0, "final.md", b"original")?;
        }
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(
            world.expect_files(&[("final.md", b"original")])?["final.md"],
            original
        );
        world.expect_stable()?;
    }
    Ok(())
}

fn check_move_and_copies(
    world: &mut World,
    old: &str,
    original: &str,
    bytes: &[u8],
    moved: bool,
) -> Result<()> {
    // Both new copies sort before the moved file. Neither can claim
    // its history, even when imported from an excluded folder.
    world.write(0, "copy.md", bytes)?;
    world.write_unnoticed(0, ".private/temp.md", bytes);
    world.rename(0, ".private/temp.md", "added.md")?;
    world.write(0, "final.md", bytes)?;
    for _ in 0..2 {
        world.push(0)?;
        world.pull_all()?;
    }
    let mut expected = vec![("copy.md", bytes), ("added.md", bytes), ("final.md", bytes)];
    if !moved {
        expected.push((old, bytes));
    }
    let ids = world.expect_files(&expected)?;
    assert_ne!(ids["copy.md"], original);
    assert_ne!(ids["added.md"], original);
    assert_eq!(ids[if moved { "final.md" } else { old }], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_save_before_the_restart_scan_can_follow_an_unobserved_move() -> Result<()> {
    for moved in [true, false] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"first")])?["note.md"].clone();
        if moved {
            world.rename_unnoticed(0, "note.md", "final.md")?;
        }
        world.reopen(0)?;
        check_move_and_copies(&mut world, "note.md", &original, b"first", moved)?;
    }
    Ok(())
}

#[test]
fn copies_and_saves_cannot_steal_a_pending_move_even_after_restart() -> Result<()> {
    for (edited, restart) in [(false, true), (false, false), (true, true), (true, false)] {
        for (committed, moved) in [(false, true), (false, false), (true, true), (true, false)] {
            let mut world = World::pair()?;
            let original = world.seed(&[("note.md", b"first")])?["note.md"].clone();
            world.rename(0, "note.md", "temp.md")?;
            let bytes = if edited {
                world.write(0, "temp.md", b"modified")?;
                b"modified".as_slice()
            } else {
                b"first".as_slice()
            };
            if committed {
                world.interrupt(0, Fault::AfterCommit)?;
            }
            if moved && committed {
                world.rename_with_pending_upload(0, "temp.md", "final.md")?;
            } else if moved {
                // A queued move can also survive a missed notification.
                world.rename_unnoticed(0, "temp.md", "final.md")?;
            }
            if restart {
                world.reopen(0)?;
            }
            if committed && moved && edited {
                world.write(0, "copy.md", bytes)?;
                world.write(0, "added.md", bytes)?;
                world.write(0, "final.md", bytes)?;
                world.push(0)?;
                world.pull_all()?;
                let ids = world.expect_files(&[
                    ("temp.md", bytes),
                    ("added.md", bytes),
                    ("copy.md", bytes),
                ])?;
                assert_eq!(ids["temp.md"], original);
                world.expect_stable()?;
            } else {
                check_move_and_copies(&mut world, "temp.md", &original, bytes, moved)?;
            }
        }
    }
    Ok(())
}

#[test]
fn a_new_empty_file_during_startup_is_independent_of_an_offline_deletion() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("old.md", b"")])?;
    world.delete_unnoticed(0, "old.md")?;
    world.reopen(0)?;
    world.write(0, "new.md", vec![])?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_files(&[("new.md", b"")])?;
    assert_ne!(ids["new.md"], original["old.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn moving_a_brand_new_file_before_the_create_event_still_uploads_it() -> Result<()> {
    let mut world = World::pair()?;
    world.write_unnoticed(0, "temp.md", b"new");
    world.rename(0, "temp.md", "note.md")?;
    world.push(0)?;
    world.pull_all()?;
    world.expect_files(&[("note.md", b"new")])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_rename_arriving_after_the_scan_rejoins_the_edited_file() -> Result<()> {
    for second_scan in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"before")])?;
        world.write_unnoticed(0, "a.md", b"after");
        world.rename_unnoticed(0, "a.md", "b.md")?;
        world.scan(0)?;
        if second_scan {
            world.write_unnoticed(0, "unrelated.md", b"other");
            world.scan(0)?;
        }
        world.notify_rename(0, "a.md", "b.md")?;
        world.reopen(0)?;
        world.push(0)?;
        world.pull_all()?;
        let mut expected = vec![("b.md", b"after".as_slice())];
        if second_scan {
            expected.push(("unrelated.md", b"other"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids["b.md"], original["a.md"]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_later_move_of_the_scanned_draft_is_not_the_original_rename() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"before")])?;
    world.rename_unnoticed(0, "a.md", "c.md")?;
    world.delete_unnoticed(0, "c.md")?;
    world.write_unnoticed(0, "b.md", b"third");
    world.scan(0)?;
    world.rename(0, "b.md", "c.md")?;
    world.notify_rename(0, "a.md", "c.md")?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_files(&[("c.md", b"third")])?;
    assert_ne!(ids["c.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn delayed_rename_over_an_identical_draft_keeps_published_history() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"same")])?;
    world.write(0, "b.md", b"same")?;
    world.delete_unnoticed(0, "b.md")?;
    world.rename_unnoticed(0, "a.md", "b.md")?;
    world.scan(0)?;
    assert!(world.notify_rename(0, "a.md", "b.md")?);
    world.reopen(0)?;
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[("b.md", b"same")])?;
    assert_eq!(ids["b.md"], original["a.md"]);
    assert_eq!(world.expect_stable()?, ids);
    Ok(())
}

#[test]
fn stale_rename_cannot_claim_an_unchanged_or_ambiguous_draft() -> Result<()> {
    for ambiguous in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"same")])?;
        world.write(0, "b.md", b"same")?;
        world.delete_unnoticed(0, "a.md")?;
        let mut expected = vec![("b.md", b"same".as_slice())];
        if ambiguous {
            world.write(0, "c.md", b"same")?;
            world.write_unnoticed(0, "b.md", b"same");
            world.write_unnoticed(0, "c.md", b"same");
            expected.push(("c.md", b"same"));
        }
        world.scan(0)?;
        assert!(!world.notify_rename(0, "a.md", "b.md")?);
        world.sync_in_order(0, 1)?;
        let ids = world.expect_files(&expected)?;
        assert!(ids.values().all(|id| id != &original["a.md"]));
        assert_eq!(world.expect_stable()?, ids);
    }
    Ok(())
}
