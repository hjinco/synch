//! V3 recovery of whole objects and unsent edits from a V2 checkpoint.
use sync_simulation_harness::{Fault, LegacyFile::*, World};
use sync_simulation_host::Result;

const NOTE: &str = "notes/기록.md";
const BASE: &[u8] = b"original";

#[test]
fn whole_files_survive_a_fresh_download_and_a_v3_edit() -> Result<()> {
    let mut world = World::pair()?;
    let image = &[0, 255, 0, 1];
    let ids = world.seed_legacy(&[(NOTE, BASE), ("image.png", image), ("empty.md", b"")])?;
    assert_eq!(world.writes(), (3, 0, 0));
    world.write(0, NOTE, b"edited")?;
    world.sync_in_order(0, 1)?;
    assert_eq!(
        world.expect_files(&[(NOTE, b"edited"), ("image.png", image), ("empty.md", b"")])?,
        ids
    );
    assert_eq!(world.writes(), (4, 1, 1));
    assert_eq!(world.expect_stable()?, ids);
    Ok(())
}

const MOVED: &str = "archive/moved.md";

#[test]
fn an_unsent_v2_create_uses_the_live_bytes_after_an_offline_upgrade() -> Result<()> {
    for latest in [b"second".as_slice(), b"another save"] {
        let (mut world, [id]) = World::from_legacy([UnsentCreate(NOTE, b"before")])?;
        world.reopen(0)?;
        world.write_unnoticed(0, NOTE, latest);
        world.scan(0)?;
        assert_eq!(world.expect_local(0, &[(NOTE, latest)])?[NOTE], id);
        assert_eq!(world.writes(), (0, 0, 0));
        world.push(0)?;
        assert_eq!(world.writes(), (1, 1, 1));
        world.expect_revision(0, &id, 1, Some(NOTE))?;
        world.pull_all()?;
        world.expect_histories(&[(NOTE, latest, &id)])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_unsent_v2_rename_or_delete_is_metadata_only_on_v3() -> Result<()> {
    for edit in [UnsentRename(NOTE, MOVED, BASE), UnsentDelete(NOTE, BASE)] {
        let (mut world, [id]) = World::from_legacy([edit])?;
        world.pull(1)?;
        world.expect_revision(1, &id, 1, Some(NOTE))?;
        world.reopen(0)?;
        world.sync_once(0)?;
        let moved = matches!(edit, UnsentRename(..));
        world.expect_revision(0, &id, 2, moved.then_some(MOVED))?;
        assert_eq!(world.writes(), (2, 0, 1));
        world.pull(1)?;
        if moved {
            world.expect_histories(&[(MOVED, BASE, &id)])?;
        } else {
            world.expect_files(&[])?;
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_unsent_move_releases_its_source_for_an_independent_v2_draft() -> Result<()> {
    let (mut world, [moved, new]) =
        World::from_legacy([UnsentRename(NOTE, MOVED, BASE), UnsentCreate(NOTE, b"new")])?;
    world.pull(1)?;
    world.reopen(0)?;
    world.sync_once(0)?;
    world.expect_revision(0, &moved, 2, Some(MOVED))?;
    world.expect_revision(0, &new, 1, Some(NOTE))?;
    world.pull(1)?;
    world.expect_histories(&[(MOVED, BASE, &moved), (NOTE, b"new", &new)])?;
    assert_eq!(world.writes(), (3, 1, 2));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_confirmed_v2_checkpoint_can_stay_idle_until_the_first_v3_edit() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([Stored(NOTE, BASE)])?;
    world.pull(1)?;
    world.reopen(0)?;
    world.sync_once(0)?;
    world.expect_histories(&[(NOTE, BASE, &id)])?;
    assert_eq!(world.writes(), (1, 0, 0));
    assert_eq!(world.downloads(0), 0);
    world.write(0, NOTE, b"converted")?;
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[(NOTE, b"converted", &id)])?;
    assert_eq!(world.writes(), (2, 1, 1));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn moving_a_whole_file_preserves_the_root_and_history_without_uploading() -> Result<()> {
    let mut world = World::pair()?;
    let id = world.seed_legacy(&[(NOTE, BASE)])?[NOTE].clone();
    world.rename(0, NOTE, MOVED)?;
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[(MOVED, BASE, &id)])?;
    assert_eq!(world.writes(), (2, 0, 1));
    world.expect_stable()?;
    world.delete(1, MOVED)?;
    world.push(1)?;
    world.pull_all()?;
    world.expect_files(&[])?;
    assert_eq!(world.writes(), (3, 0, 2));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn excluding_a_folder_keeps_its_v2_draft_private_across_upgrade() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([UnsentSave(NOTE, BASE, b"private")])?;
    world.pull(1)?;
    world.reopen_excluding(0, &["notes"])?;
    world.write(0, "other.md", b"public")?;
    world.sync_in_order(0, 1)?;
    assert_eq!(world.files(0)[NOTE], b"private");
    assert_eq!(world.files(1)[NOTE], BASE);
    assert_eq!(world.files(1)["other.md"], b"public");
    assert_eq!(world.writes(), (2, 1, 1));
    world.reopen_excluding(0, &[])?;
    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[(NOTE, b"private"), ("other.md", b"public")])?;
    assert_eq!(ids[NOTE], id);
    assert_eq!(world.writes(), (3, 2, 2));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn the_first_v3_upload_of_a_v2_draft_can_resume_after_interruption() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([UnsentSave(NOTE, BASE, b"edited")])?;
    world.pull(1)?;
    world.reopen(0)?;
    world.interrupt(0, Fault::UploadInterrupted)?;
    assert_eq!(world.writes(), (1, 1, 0));
    assert_eq!(world.files(0)[NOTE], b"edited");
    assert_eq!(world.files(1)[NOTE], BASE);
    world.sync_in_order(0, 1)?;
    world.expect_histories(&[(NOTE, b"edited", &id)])?;
    // Probing the interrupted upload returns invalid_upload. Only the
    // replacement upload publishes a revision.
    assert_eq!(world.writes(), (2, 2, 2));
    world.expect_revision(0, &id, 2, Some(NOTE))?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_watching_v3_peer_receives_a_converted_draft_without_a_manual_pull() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([UnsentCreate(NOTE, BASE)])?;
    world.reopen(0)?;
    world.watch(1)?;
    world.push(0)?;
    world.run_until_idle()?;
    world.expect_histories(&[(NOTE, BASE, &id)])?;
    assert_eq!(world.writes(), (1, 1, 1));
    world.stop_watching(1)?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_whole_file_installed_before_a_crash_is_recovered_without_a_second_download() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([Stored(NOTE, BASE)])?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[NOTE], BASE);
    assert_eq!(world.checkpoint(1), 0);
    assert_eq!(world.downloads(1), 1);
    world.pull(1)?;
    world.expect_histories(&[(NOTE, BASE, &id)])?;
    assert_eq!(world.downloads(1), 1);
    world.expect_stable()?;
    Ok(())
}
