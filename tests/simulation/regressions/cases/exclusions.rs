use sync_simulation_harness::World;
use sync_simulation_host::Result;

#[test]
fn the_watcher_and_manual_scan_keep_excluded_files_local() -> Result<()> {
    let world = World::pair()?;
    world.seed(&[])?;
    world.start_watching()?;
    let before = world.writes();
    for path in [".private/secret.md", "file.bin", ".obsidian/app.json"] {
        world.write_online(0, path, b"private")?;
        assert_eq!(world.writes(), before);
        world.manual_sync(0)?;
        assert_eq!(world.writes(), before);
        assert_eq!(world.files(0)[path], b"private");
        assert!(world.files(1).is_empty());
    }
    world.write_online(0, "public.md", b"shared")?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)["public.md"], b"shared");
    Ok(())
}

const NOTE: &str = "notes/draft.md";

#[test]
fn including_a_folder_after_restart_fetches_only_the_latest_contents() -> Result<()> {
    let mut world = World::pair()?;
    world.reopen_excluding(1, &["notes"])?;
    for contents in [b"first".as_slice(), b"latest"] {
        world.write(0, NOTE, contents)?;
        world.push(0)?;
        world.pull(1)?;
        assert!(world.files(1).is_empty());
        assert!(world.cursors_aligned());
    }
    let before = world.writes();
    world.reopen(1)?;
    world.pull(1)?;
    assert!(world.files(1).is_empty());
    world.reopen_excluding(1, &[])?;
    world.pull_all()?;
    world.expect_files(&[(NOTE, b"latest")])?;
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_remote_deletion_waits_until_the_folder_is_included_again() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[(NOTE, b"local copy")])?;
    world.reopen_excluding(1, &["notes"])?;
    world.delete(0, NOTE)?;
    world.push(0)?;
    let before = world.writes();
    world.pull(1)?;
    assert!(world.files(0).is_empty());
    assert_eq!(world.files(1)[NOTE], b"local copy");
    world.reopen_excluding(1, &[])?;
    world.pull_all()?;
    world.expect_files(&[])?;
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn excluding_an_unsent_edit_still_allows_other_notes_to_sync() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[(NOTE, b"before")])?;
    world.write(0, NOTE, b"private")?;
    world.write(0, "visible.md", b"public")?;
    world.reopen_excluding(0, &["notes"])?;
    world.push(0)?;
    world.pull(1)?;
    assert_eq!(world.files(1)[NOTE], b"before");
    assert_eq!(world.files(1)["visible.md"], b"public");
    assert_eq!(world.files(0)[NOTE], b"private");
    assert_eq!(world.cursor(), 2);

    world.reopen_excluding(0, &[])?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_files(&[(NOTE, b"private"), ("visible.md", b"public")])?;
    assert_eq!(ids[NOTE], original[NOTE]);
    assert_eq!(world.cursor(), 3);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_local_move_into_an_excluded_folder_waits_to_receive_the_remote_edit() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[(NOTE, b"initial")])?;
    let moved = "archive/note.md";
    world.rename(1, NOTE, moved)?;
    world.reopen_excluding(1, &["archive"])?;
    world.write(0, NOTE, b"edited")?;
    world.push(0)?;
    let before = world.writes();
    world.pull(1)?;
    world.push(1)?;
    assert_eq!(world.files(1)[moved], b"initial");
    assert_eq!(world.files(0)[NOTE], b"edited");
    assert_eq!(world.writes(), before);

    world.reopen_excluding(1, &[])?;
    world.pull(1)?;
    assert_eq!(world.files(1)[moved], b"edited");
    world.push(1)?;
    world.pull_all()?;
    let ids = world.expect_files(&[(moved, b"edited")])?;
    assert_eq!(ids[moved], original[NOTE]);
    assert_eq!(world.cursor(), before.0 + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_second_move_waits_while_its_intermediate_folder_is_excluded() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[(NOTE, b"initial")])?;
    let intermediate = "archive/intermediate.md";
    world.rename(0, NOTE, intermediate)?;
    world.push(0)?;
    world.cancel_after_install(1, intermediate)?;
    world.reopen_excluding(1, &["archive"])?;
    world.rename(0, intermediate, "final.md")?;
    world.push(0)?;
    let before = world.writes();
    world.pull(1)?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)[intermediate], b"initial");
    world.reopen_excluding(1, &[])?;
    world.pull_all()?;
    let ids = world.expect_files(&[("final.md", b"initial")])?;
    assert_eq!(ids["final.md"], original[NOTE]);
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn excluding_an_unsent_draft_still_allows_other_notes_to_sync() -> Result<()> {
    let mut world = World::pair()?;
    world.write(0, NOTE, b"private")?;
    world.write(0, "visible.md", b"public")?;
    world.reopen_excluding(0, &["notes"])?;
    world.push(0)?;
    world.pull(1)?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)["visible.md"], b"public");
    assert_eq!(world.files(0)[NOTE], b"private");
    assert_eq!(world.cursor(), 1);

    world.reopen_excluding(0, &[])?;
    world.push(0)?;
    world.pull_all()?;
    world.expect_files(&[(NOTE, b"private"), ("visible.md", b"public")])?;
    assert_eq!(world.cursor(), 2);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn re_including_drafts_publishes_only_the_latest_surviving_files() -> Result<()> {
    let mut world = World::pair()?;
    let removed = "notes/removed.md";
    world.write(0, NOTE, b"first")?;
    world.write(0, removed, b"discard")?;
    let before = world.writes();
    world.reopen_excluding(0, &["notes"])?;
    world.scan(0)?;
    world.push(0)?;
    world.write_unnoticed(0, NOTE, b"latest");
    world.delete_unnoticed(0, removed)?;
    world.reopen(0)?;
    world.scan(0)?;
    world.push(0)?;
    assert_eq!(world.writes(), before);
    assert_eq!(world.files(0)[NOTE], b"latest");

    world.reopen_excluding(0, &[])?;
    world.sync_in_order(0, 1)?;
    world.expect_files(&[(NOTE, b"latest")])?;
    assert_eq!(world.cursor(), before.0 + 1);
    world.expect_stable()?;
    Ok(())
}
