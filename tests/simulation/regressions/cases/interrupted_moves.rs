//! Moving an upload source again while its receipt is still outstanding.
use sync_simulation_harness::{
    Fault,
    UploadStage::{self, Commit, Upload},
    World,
};
use sync_simulation_host::Result;

fn interrupted(at: UploadStage, copy: bool) -> Result<(World, String)> {
    let world = World::pair()?;
    let mut files = vec![("a.md", b"before".as_slice())];
    if copy {
        files.push(("copy.md", b"edited"));
    }
    let original = world.seed(&files)?["a.md"].clone();
    world.rename(0, "a.md", "b.md")?;
    world.write(0, "b.md", b"edited")?;
    world.cancel_upload(0, at)?;
    Ok((world, original))
}

fn settle(world: &World) -> Result<()> {
    world.scan(0)?;
    world.settle_edits(0)?;
    world.pull_all()
}

#[test]
fn moving_again_during_an_upload_keeps_history_when_the_original_name_is_reused() -> Result<()> {
    for (at, reuse_first, restart, replacement) in [
        (Upload, false, false, b"new".as_slice()),
        (Commit, true, false, b"new"),
        (Upload, false, true, b"new"),
        (Commit, true, true, b"new"),
        (Upload, true, false, b"edited"),
        (Commit, false, false, b"edited"),
    ] {
        let (mut world, original) = interrupted(at, false)?;
        if reuse_first {
            world.write(0, "a.md", replacement)?;
        }
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        if !reuse_first {
            world.write(0, "a.md", replacement)?;
        }
        if restart {
            world.reopen(0)?;
        }
        settle(&world)?;
        let ids = world.expect_files(&[("c.md", b"edited"), ("a.md", replacement)])?;
        assert_eq!(ids["c.md"], original, "{at:?} restart={restart}");
        assert_ne!(ids["a.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_copy_cannot_override_a_witnessed_rename_or_undo() -> Result<()> {
    for at in [Upload, Commit] {
        for target in ["a.md", "c.md"] {
            let (mut world, original) = interrupted(at, false)?;
            world.write_unnoticed(0, "copy.md", b"edited");
            world.rename_with_pending_upload(0, "b.md", target)?;
            world.write_unnoticed(0, "a.md", b"later");
            settle(&world)?;
            let mut expected = vec![("a.md", b"later".as_slice()), ("copy.md", b"edited")];
            if target != "a.md" {
                expected.push((target, b"edited"));
            }
            let ids = world.expect_files(&expected)?;
            assert_eq!(ids[target], original, "{at:?} target={target}");
            assert_ne!(ids["copy.md"], original);
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn a_missing_identical_file_cannot_claim_a_witnessed_move() -> Result<()> {
    for at in [Upload, Commit] {
        let (mut world, original) = interrupted(at, true)?;
        world.delete_unnoticed(0, "copy.md")?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write_unnoticed(0, "a.md", b"later");
        settle(&world)?;
        let ids = world.expect_files(&[("c.md", b"edited"), ("a.md", b"later")])?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids["a.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_missed_second_rename_preserves_both_files() -> Result<()> {
    for notified in [false, true] {
        let (mut world, original) = interrupted(Upload, false)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        if notified {
            world.rename(0, "c.md", "d.md")?;
        } else {
            world.rename_unnoticed(0, "c.md", "d.md")?;
        }
        world.write_unnoticed(0, "a.md", b"later");
        settle(&world)?;
        let ids = world.expect_files(&[("d.md", b"edited"), ("a.md", b"later")])?;
        if notified {
            assert_eq!(ids["d.md"], original);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn saving_the_moved_note_before_receipt_does_not_publish_a_second_history() -> Result<()> {
    for at in [Upload, Commit] {
        for undo in [false, true] {
            let (mut world, original) = interrupted(at, false)?;
            world.rename_with_pending_upload(0, "b.md", "c.md")?;
            world.write(0, "c.md", b"newer")?;
            world.write(0, "c.md", b"latest")?;
            if undo {
                world.rename(0, "c.md", "b.md")?;
            }
            settle(&world)?;
            let target = if undo { "b.md" } else { "c.md" };
            assert_eq!(
                world.expect_files(&[(target, b"latest")])?[target],
                original
            );
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn a_new_save_after_a_lost_reply_preserves_both_revisions() -> Result<()> {
    for edited in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"before")])?["a.md"].clone();
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited")?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        world.scan(0)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"latest")?;
        settle(&world)?;
        if edited {
            let copy = super::conflict_path(&world)?;
            let ids = world.expect_files(&[("b.md", b"edited"), (&copy, b"latest")])?;
            assert_eq!(ids["b.md"], original);
            world.expect_stable()?;
            continue;
        }
        assert_eq!(
            world.expect_files(&[("c.md", b"latest")])?["c.md"],
            original
        );
        world.rename(0, "c.md", "b.md")?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(
            world.expect_files(&[("b.md", b"latest")])?["b.md"],
            original
        );
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn deleting_a_deferred_destination_ends_the_observed_move() -> Result<()> {
    for missed_create in [false, true] {
        let (mut world, original) = interrupted(Upload, false)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"newer")?;
        world.delete(0, "c.md")?;
        if missed_create {
            world.write_unnoticed(0, "c.md", b"unrelated");
            world.write(0, "c.md", b"latest")?;
        } else {
            world.write(0, "c.md", b"newer")?;
        }
        settle(&world)?;
        let saved = if missed_create {
            b"latest".as_slice()
        } else {
            b"newer"
        };
        assert_ne!(world.expect_files(&[("c.md", saved)])?["c.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn saving_the_destination_then_reusing_the_upload_source_keeps_both_files() -> Result<()> {
    for at in [Upload, Commit] {
        let (mut world, original) = interrupted(at, false)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"latest")?;
        world.write_unnoticed(0, "b.md", b"independent");
        settle(&world)?;
        let ids = world.expect_files(&[("c.md", b"latest"), ("b.md", b"independent")])?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids["b.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_undo_ends_the_move_even_when_the_former_target_is_reused() -> Result<()> {
    for (at, restart) in [
        (Upload, false),
        (Upload, true),
        (Commit, false),
        (Commit, true),
    ] {
        let (mut world, original) = interrupted(at, false)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"latest")?;
        world.rename(0, "c.md", "b.md")?;
        world.write(0, "c.md", b"latest")?;
        if restart {
            world.reopen(0)?;
        }
        settle(&world)?;
        let ids = world.expect_files(&[("b.md", b"latest"), ("c.md", b"latest")])?;
        assert_eq!(ids["b.md"], original);
        assert_ne!(ids["c.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_recreated_source_cannot_hide_a_saved_move_after_a_lost_receipt() -> Result<()> {
    for replacement in [b"other".as_slice(), b"latest", b"edited"] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"before")])?["a.md"].clone();
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited")?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.scan(0)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"latest")?;
        world.write_unnoticed(0, "b.md", replacement);
        settle(&world)?;
        let files = world.files(0);
        let mut copies: Vec<_> = files
            .iter()
            .filter(|(name, _)| name.contains(" (conflict "))
            .map(|(_, b)| b.as_slice())
            .collect();
        copies.sort();
        let mut expected = vec![b"latest".as_slice(), replacement];
        expected.sort();
        assert_eq!(copies, expected);
        assert_eq!(files["b.md"], b"edited");
        assert_eq!(world.expect_snapshot(&files)?["b.md"], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_move_and_its_recreated_source_cannot_straddle_scan_batches() -> Result<()> {
    let (mut world, original) = interrupted(Upload, false)?;
    world.rename_with_pending_upload(0, "b.md", "c.md")?;
    world.write(0, "c.md", b"latest")?;
    world.write_unnoticed(0, "b.md", b"independent");
    world.scan(0)?;
    world.try_push_edits(0)?;
    let mut expected = std::collections::BTreeMap::from([
        ("c.md".to_owned(), b"latest".to_vec()),
        ("b.md".to_owned(), b"independent".to_vec()),
    ]);
    for i in 0..500 {
        let path = format!("bb{i}.md");
        world.write_unnoticed(0, &path, b"unrelated");
        expected.insert(path, b"unrelated".to_vec());
    }
    world.scan(0)?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_snapshot(&expected)?;
    assert_eq!(ids["c.md"], original);
    assert_ne!(ids["b.md"], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn moving_an_identical_replacement_does_not_redirect_the_first_move() -> Result<()> {
    let (mut world, original) = interrupted(Upload, false)?;
    world.rename_with_pending_upload(0, "b.md", "c.md")?;
    world.write(0, "c.md", b"latest")?;
    world.write(0, "b.md", b"edited")?;
    world.rename(0, "b.md", "d.md")?;
    settle(&world)?;
    let ids = world.expect_files(&[("c.md", b"latest"), ("d.md", b"edited")])?;
    assert_eq!(ids["c.md"], original);
    assert_ne!(ids["d.md"], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_new_create_at_the_source_cannot_rewrite_an_edit_reopened_for_rescan() -> Result<()> {
    for rename in [false, true] {
        let (mut world, original) = interrupted(Upload, false)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.write(0, "c.md", b"latest")?;
        world.scan(0)?;
        world.try_push_edits(0)?;
        world.write(0, "b.md", b"replacement")?;
        let replacement = if rename {
            world.rename(0, "b.md", "d.md")?;
            "d.md"
        } else {
            "b.md"
        };
        settle(&world)?;
        let ids = world.expect_files(&[("c.md", b"latest"), (replacement, b"replacement")])?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids[replacement], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_saved_move_still_awaiting_receipt_survives_a_restart() -> Result<()> {
    for at in [Upload, Commit] {
        for scan in [false, true] {
            let (mut world, original) = interrupted(at, false)?;
            world.rename_with_pending_upload(0, "b.md", "c.md")?;
            world.write(0, "c.md", b"latest")?;
            if scan {
                world.scan(0)?;
            }
            world.reopen(0)?;
            settle(&world)?;
            assert_eq!(
                world.expect_files(&[("c.md", b"latest")])?["c.md"],
                original
            );
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn restart_after_a_delete_cannot_give_the_old_upload_a_new_files_history() -> Result<()> {
    for edited in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("a.md", b"original"), ("other.md", b"unrelated")])?;
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited")?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        world.rename_with_pending_upload(0, "b.md", "c.md")?;
        world.scan(0)?;
        world.delete(0, "c.md")?;
        // The next rename reached disk, but the watcher was lost on restart.
        world.rename_unnoticed(0, "other.md", "b.md")?;
        world.reopen(0)?;
        settle(&world)?;
        if edited {
            let copy = super::conflict_path(&world)?;
            world.expect_histories(&[
                ("b.md", b"edited", &ids["a.md"]),
                (&copy, b"unrelated", &ids["other.md"]),
            ])?;
            world.expect_stable()?;
            continue;
        }
        assert_eq!(
            world.expect_files(&[("b.md", b"unrelated")])?["b.md"],
            ids["other.md"]
        );
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_lost_first_reply_preserves_a_later_move_and_save_across_restart() -> Result<()> {
    let mut world = World::pair()?;
    world.write(0, "b.md", b"original")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.pull(1)?;
    let original = world.verify_store(1)?["b.md"].clone();
    world.rename_with_pending_upload(0, "b.md", "c.md")?;
    world.write(0, "c.md", b"latest")?;
    world.reopen(0)?;
    settle(&world)?;
    world.expect_histories(&[("c.md", b"latest", &original)])?;
    world.expect_stable()?;
    Ok(())
}
