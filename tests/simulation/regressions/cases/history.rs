use sync_simulation_harness::{
    Fault,
    LegacyFile::{Deleted, UnsentCreate, UnsentRename},
    Selection, UploadStage, World,
};
use sync_simulation_host::Result;

const NOTE: &str = "기록/note.md";
const OLD: &[u8] = "first line\n원본\n".as_bytes();
const CURRENT: &[u8] = b"current";

fn edited() -> Result<(World, String, Selection)> {
    let world = World::pair()?;
    let original = world.seed_legacy(&[(NOTE, OLD)])?;
    world.write(0, NOTE, CURRENT)?;
    world.push(0)?;
    world.pull(1)?;
    world.expect_histories(&[(NOTE, CURRENT, &original[NOTE])])?;
    let selected = world.select_version(1, NOTE, 1)?;
    Ok((world, original[NOTE].clone(), selected))
}

#[test]
fn preview_and_restore_a_legacy_version_after_reopening() -> Result<()> {
    let (mut world, id, selected) = edited()?;
    world.reopen(1)?;
    let before = world.writes();
    let checkpoint = world.checkpoint(1);
    assert_eq!(
        world.preview_version(1, &selected)?,
        (NOTE.into(), OLD.into())
    );
    assert_eq!(world.writes(), before);
    assert_eq!(world.checkpoint(1), checkpoint);
    world.expect_histories(&[(NOTE, CURRENT, &id)])?;

    world.restore_version(1, &selected)?;
    assert_eq!(world.files(1)[NOTE], OLD);
    assert_eq!(world.files(0)[NOTE], CURRENT);
    assert_eq!(world.writes(), (before.0 + 1, before.1, before.2 + 1));
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &id)])?;
    let previous = world.select_version(0, NOTE, 2)?;
    assert_eq!(
        world.preview_version(0, &previous)?,
        (NOTE.into(), CURRENT.into())
    );
    world.expect_stable()?;
    Ok(())
}

#[test]
fn restore_protects_an_unobserved_save() -> Result<()> {
    for restart in [false, true] {
        let (mut world, id, selected) = edited()?;
        world.scan(1)?;
        world.write_unnoticed(1, NOTE, b"unsynced");
        if restart {
            world.reopen(1)?;
        }
        let before = world.writes();
        let error = world.restore_version(1, &selected).unwrap_err();
        assert_eq!(
            error.to_string(),
            "Sync local changes before restoring version history."
        );
        assert_eq!(world.writes(), before);
        assert_eq!(world.files(1)[NOTE], b"unsynced");
        assert_eq!(world.files(0)[NOTE], CURRENT);
        world.sync_once(1)?;
        world.pull(0)?;
        world.expect_histories(&[(NOTE, b"unsynced", &id)])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_lost_restore_reply_does_not_create_a_second_revision() -> Result<()> {
    let (mut world, id, selected) = edited()?;
    let before = world.writes();
    world.interrupt_restore(1, &selected)?;
    assert_eq!(world.cursor(), before.0 + 1);
    assert_eq!(world.checkpoint(1), before.0);
    assert_eq!(world.files(1)[NOTE], CURRENT);
    world.restore_version(1, &selected)?;
    assert_eq!(world.writes(), (before.0 + 1, before.1, before.2 + 1));
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &id)])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn deleted_batch_restores_the_selected_whole_and_keeps_a_newer_remote_change() -> Result<()> {
    let mut world = World::pair()?;
    let other = "other.md";
    let ids = world.seed_legacy(&[(NOTE, OLD), (other, b"old")])?;
    world.delete(0, NOTE)?;
    world.delete(0, other)?;
    world.push(0)?;
    world.pull_all()?;
    world.expect_files(&[])?;
    let stale = (ids[other].as_str(), 2);
    assert_eq!(world.restore_deleted(0, &[stale])?, (1, 0));
    world.write(0, other, b"newer")?;
    world.push(0)?;
    assert!(world.files(1).is_empty());
    let before = world.writes();
    assert_eq!(world.restore_deleted(1, &[(&ids[NOTE], 2), stale])?, (1, 1));
    assert_eq!(world.writes(), (before.0 + 1, before.1, before.2 + 1));
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &ids[NOTE]), (other, b"newer", &ids[other])])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn restored_note_reaches_a_restarted_replica_and_one_that_missed_the_delete() -> Result<()> {
    let mut world = World::replicas(3)?;
    let ids = world.seed_legacy(&[(NOTE, OLD)])?;
    world.delete(0, NOTE)?;
    world.push(0)?;
    world.pull(1)?;
    assert!(world.files(1).is_empty());
    assert_eq!(world.files(2)[NOTE], OLD);
    world.write(2, "offline.md", b"pending")?;
    assert_eq!(world.restore_deleted(0, &[(&ids[NOTE], 2)])?, (1, 0));
    world.interrupt(1, Fault::WriteError)?;
    assert!(world.files(1).is_empty());
    assert_eq!(world.checkpoint(1), 2);
    world.reopen(1)?;
    world.pull(1)?;
    assert_eq!(world.files(1)[NOTE], OLD);
    world.sync_once(2)?;
    world.pull_all()?;
    let restored = world.expect_files(&[(NOTE, OLD), ("offline.md", b"pending")])?;
    assert_eq!(restored[NOTE], ids[NOTE]);
    assert_eq!(world.writes(), (4, 1, 3));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn restoring_a_deletion_protects_an_unobserved_save() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed_legacy(&[(NOTE, OLD)])?;
    let id = &ids[NOTE];
    world.delete(0, NOTE)?;
    world.push(0)?;
    world.pull(1)?;
    assert_eq!(world.restore_deleted(1, &[(id, 2)])?, (1, 0));
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, id)])?;
    let deletion = world.select_version(0, NOTE, 2)?;
    let before = world.writes();
    world.write_unnoticed(0, NOTE, b"unsynced");
    let error = world.restore_version(0, &deletion).unwrap_err();
    assert_eq!(
        error.to_string(),
        "Sync local changes before restoring version history."
    );
    assert_eq!(world.writes(), before);
    assert_eq!(world.files(0)[NOTE], b"unsynced");
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[(NOTE, b"unsynced", id)])?;
    let before = world.writes();
    world.restore_version(0, &deletion)?;
    assert!(world.files(0).is_empty());
    assert_eq!(world.files(1)[NOTE], b"unsynced");
    assert_eq!(world.writes(), (before.0 + 1, before.1, before.2 + 1));
    world.pull(1)?;
    world.expect_files(&[])?;
    world.expect_stable()?;
    Ok(())
}

// The original device still has a V2 tombstone. The other device first
// sees the note after deletion and restores the encrypted whole on V3.
fn restore_on_v3(world: &mut World, id: &str) -> Result<()> {
    world.reopen(0)?;
    world.pull(1)?;
    assert!(world.files(1).is_empty());
    assert_eq!(world.restore_deleted(1, &[(id, 2)])?, (1, 0));
    assert_eq!(world.files(1)[NOTE], OLD);
    assert_eq!(world.writes(), (3, 0, 1));
    Ok(())
}

fn restored_after_upgrade() -> Result<(World, String)> {
    let (mut world, [id]) = World::from_legacy([Deleted(NOTE, OLD)])?;
    restore_on_v3(&mut world, &id)?;
    assert!(world.files(0).is_empty());
    Ok((world, id))
}

#[test]
fn a_v3_peer_can_restore_a_note_that_was_already_deleted_on_v2() -> Result<()> {
    let (mut world, id) = restored_after_upgrade()?;
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &id)])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn the_deleting_device_can_first_see_the_restore_after_a_later_edit_or_move() -> Result<()> {
    for moved in [false, true] {
        let (mut world, id) = restored_after_upgrade()?;
        let name = if moved { "moved.md" } else { NOTE };
        world.write(1, NOTE, CURRENT)?;
        if moved {
            world.rename(1, NOTE, name)?;
        }
        world.push(1)?;
        world.pull(0)?;
        world.expect_histories(&[(name, CURRENT, &id)])?;
        assert_eq!(world.writes(), (4, 1, 2));
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn restoring_over_a_v2_tombstone_cannot_overwrite_a_new_untracked_file() -> Result<()> {
    let (mut world, id) = restored_after_upgrade()?;
    // Complete the required opening scan before the missed watcher event.
    world.scan(0)?;
    world.write_unnoticed(0, NOTE, b"private");
    let before = world.writes();
    world.pull(0)?;
    assert_eq!(world.files(0)[NOTE], b"private");
    assert_eq!(world.writes(), before);
    assert_eq!(world.downloads(0), 0);
    assert_eq!(world.checkpoint(0), 2);
    world.local_snapshot(0)?.expect_files(&[])?;
    // Move the untracked file away, then retry the outstanding restore.
    let other = "other.md";
    world.rename_unnoticed(0, NOTE, other)?;
    world.pull(0)?;
    assert_eq!(world.files(0)[NOTE], OLD);
    assert_eq!(world.files(0)[other], b"private");
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[(NOTE, OLD), (other, b"private")])?;
    assert_eq!(ids[NOTE], id);
    assert_ne!(ids[other], id);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn restoring_over_a_v2_tombstone_recovers_a_crash_after_publishing_the_whole() -> Result<()> {
    let (mut world, id) = restored_after_upgrade()?;
    world.interrupt(0, Fault::AfterWrite)?;
    assert_eq!(world.checkpoint(0), 2);
    assert_eq!(world.files(0)[NOTE], OLD);
    assert_eq!(world.downloads(0), 1);
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &id)])?;
    assert_eq!(world.downloads(0), 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_new_file_sharing_a_restored_name_keeps_its_own_history() -> Result<()> {
    for interrupt in [false, true] {
        let (mut world, id) = restored_after_upgrade()?;
        world.write(0, NOTE, b"private")?;
        let draft = world.expect_local(0, &[(NOTE, b"private")])?[NOTE].clone();
        assert_ne!(draft, id);
        if interrupt {
            world.interrupt(0, Fault::AfterWrite)?;
            assert!(world.files(0).values().any(|bytes| bytes == b"private"));
            assert_eq!(world.writes(), (3, 0, 1));
        }
        world.sync_once(0)?;
        let copy = super::conflict_path(&world)?;
        assert_eq!(world.files(0)[NOTE], OLD);
        assert_eq!(world.files(0)[&copy], b"private");
        world.pull(1)?;
        world.expect_histories(&[(NOTE, OLD, &id), (&copy, b"private", &draft)])?;
        assert_eq!(world.writes(), (4, 1, 2));
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_pending_v2_create_yields_to_a_restore_without_losing_its_own_history() -> Result<()> {
    let (mut world, [id, draft]) =
        World::from_legacy([Deleted(NOTE, OLD), UnsentCreate(NOTE, b"private")])?;
    assert_ne!(draft, id);
    restore_on_v3(&mut world, &id)?;
    world.pull(0)?;
    let copy = super::conflict_path(&world)?;
    assert_eq!(world.files(0)[NOTE], OLD);
    assert_eq!(world.files(0)[&copy], b"private");
    world.expect_revision(0, &draft, 1, Some(&copy))?;
    world.pull(1)?;
    world.expect_histories(&[(NOTE, OLD, &id), (&copy, b"private", &draft)])?;
    assert_eq!(world.writes(), (4, 1, 2));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_pending_v2_move_yields_to_a_restore_and_keeps_the_published_name() -> Result<()> {
    let other = "other.md";
    let (mut world, [id, moved]) =
        World::from_legacy([Deleted(NOTE, OLD), UnsentRename(other, NOTE, b"other")])?;
    world.reopen(0)?;
    world.pull(1)?;
    assert_eq!(world.restore_deleted(1, &[(&id, 2)])?, (1, 0));
    assert_eq!(world.files(0)[NOTE], b"other");
    world.pull(0)?;
    world.expect_histories(&[(NOTE, OLD, &id), (other, b"other", &moved)])?;
    assert_eq!(world.writes(), (4, 0, 1));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_v3_create_with_an_interrupted_upload_yields_to_a_restore() -> Result<()> {
    for reading in [true, false] {
        let (mut world, id) = restored_after_upgrade()?;
        world.write(0, NOTE, b"private")?;
        let draft = world.expect_local(0, &[(NOTE, b"private")])?[NOTE].clone();
        if reading {
            world.cancel_upload(0, UploadStage::Reading)?;
            world.reopen(0)?;
        } else {
            world.interrupt(0, Fault::UploadInterrupted)?;
        }
        let puts = usize::from(!reading);
        assert_eq!(world.writes(), (3, puts, 1));
        world.pull(0)?;
        let copy = super::conflict_path(&world)?;
        let published = world.verify_store(0)?[&copy].clone();
        assert_ne!(published, draft);
        world.expect_revision(0, &published, 1, Some(&copy))?;
        world.pull(1)?;
        world.expect_histories(&[(NOTE, OLD, &id), (&copy, b"private", &published)])?;
        assert_eq!(world.writes(), (4, puts + 1, 2));
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_restored_path_preserves_the_first_commit_identity_across_restart() -> Result<()> {
    for accepted in [true, false] {
        let (mut world, id) = restored_after_upgrade()?;
        world.write(0, NOTE, b"private")?;
        let draft = world.expect_local(0, &[(NOTE, b"private")])?[NOTE].clone();
        if accepted {
            world.interrupt(0, Fault::AfterCommit)?;
        } else {
            world.cancel_upload(0, UploadStage::Commit)?;
            world.reopen(0)?;
        }
        assert_eq!(world.cursor(), if accepted { 4 } else { 3 });
        world.pull(0)?;
        let copy = super::conflict_path(&world)?;
        let published = world.verify_store(0)?[&copy].clone();
        assert_eq!(published, draft);
        world.expect_revision(0, &published, if accepted { 2 } else { 1 }, Some(&copy))?;
        let writes = if accepted { (5, 1, 2) } else { (4, 2, 2) };
        assert_eq!(world.writes(), writes);
        world.pull(1)?;
        world.expect_histories(&[(NOTE, OLD, &id), (&copy, b"private", &published)])?;
        assert_eq!(world.writes(), writes);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn recovering_a_moved_restore_does_not_reclaim_its_reused_old_name() -> Result<()> {
    let (mut world, id) = restored_after_upgrade()?;
    let moved = "moved.md";
    world.rename(1, NOTE, moved)?;
    world.push(1)?;
    world.write(0, NOTE, b"private")?;
    let draft = world.expect_local(0, &[(NOTE, b"private")])?[NOTE].clone();
    assert_ne!(draft, id);
    world.interrupt(0, Fault::AfterWrite)?;
    assert_eq!(world.checkpoint(0), 2);
    assert_eq!(world.files(0)[NOTE], b"private");
    assert_eq!(world.files(0)[moved], OLD);
    world.scan_without_lookup(0)?;
    let rebuilt = world.new_draft_id(0, NOTE)?;
    assert_ne!(rebuilt, draft);
    world.write(1, moved, CURRENT)?;
    world.push(1)?;
    world.sync_once(0)?;
    world.pull(1)?;
    world.expect_histories(&[(moved, CURRENT, &id), (NOTE, b"private", &rebuilt)])?;
    assert_eq!(world.writes(), (6, 2, 4));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_metadata_move_interrupted_at_commit_can_resume_after_a_restore() -> Result<()> {
    let mut world = World::pair()?;
    let other = "other.md";
    let ids = world.seed_legacy(&[(NOTE, OLD), (other, b"private")])?;
    world.delete(0, NOTE)?;
    world.push(0)?;
    world.pull_all()?;
    world.rename(0, other, NOTE)?;
    world.cancel_upload(0, UploadStage::Commit)?;
    world.reopen(0)?;
    assert_eq!(world.restore_deleted(1, &[(&ids[NOTE], 2)])?, (1, 0));
    assert_eq!(world.writes(), (4, 0, 2));
    world.pull(0)?;
    world.sync_once(0)?;
    world.pull(1)?;
    let copy = super::conflict_path(&world)?;
    world.expect_histories(&[(NOTE, OLD, &ids[NOTE]), (&copy, b"private", &ids[other])])?;
    assert_eq!(world.writes(), (6, 0, 4));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_new_peer_can_receive_a_restore_over_an_interrupted_create() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([Deleted(NOTE, OLD)])?;
    world.write(1, NOTE, b"private")?;
    world.interrupt(1, Fault::UploadInterrupted)?;
    assert_eq!(world.restore_deleted(0, &[(&id, 2)])?, (1, 0));
    world.pull(1)?;
    world.sync_once(1)?;
    world.pull(0)?;
    let copy = super::conflict_path(&world)?;
    let ids = world.expect_files(&[(NOTE, OLD), (&copy, b"private")])?;
    assert_eq!(ids[NOTE], id);
    assert_ne!(ids[&copy], id);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_reused_source_of_an_unsent_move_survives_a_restore() -> Result<()> {
    let other = "other.md";
    let deleted = Deleted(NOTE, OLD);
    let renamed = UnsentRename(other, NOTE, b"moved");
    for tracked in [true, false] {
        let (mut world, id, moved, replacement) = if tracked {
            let (world, [id, moved, new]) =
                World::from_legacy([deleted, renamed, UnsentCreate(other, b"new")])?;
            (world, id, moved, Some(new))
        } else {
            let (world, [id, moved]) = World::from_legacy([deleted, renamed])?;
            world.write_unnoticed(0, other, b"new");
            (world, id, moved, None)
        };
        world.pull(1)?;
        assert_eq!(world.restore_deleted(1, &[(&id, 2)])?, (1, 0));
        world.reopen(0)?;
        world.sync_once(0)?;
        let copy = super::conflict_path(&world)?;
        world.pull(1)?;
        let ids = world.expect_files(&[(NOTE, OLD), (&copy, b"moved"), (other, b"new")])?;
        assert_eq!(ids[NOTE], id);
        assert_eq!(ids[&copy], moved);
        assert_ne!(ids[other], id);
        assert_ne!(ids[other], moved);
        if let Some(new) = replacement {
            assert_eq!(ids[other], new);
        }
        assert_eq!(world.writes(), (6, 2, 3));
        world.expect_stable()?;
    }
    Ok(())
}
