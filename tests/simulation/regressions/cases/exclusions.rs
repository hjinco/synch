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

const ARCHIVE: &str = "Archive/a.md";

fn archived() -> Result<(World, String)> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"base")])?;
    world.reopen_excluding(1, &["Archive"])?;
    world.rename(0, "a.md", ARCHIVE)?;
    world.write(0, ARCHIVE, b"archived")?;
    world.push(0)?;
    world.pull(1)?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)["a.md"], b"base");
    assert!(world.cursors_aligned());
    Ok((world, original["a.md"].clone()))
}

// Match generated names by their original paths. The expected contents
// and number of conflict copies come from the offline edits.
fn expect_copies(world: &World, files: &[(&str, &[u8])], copies: &[(&str, &[u8])]) -> Result<()> {
    let mut actual = world.files(1);
    for &(path, bytes) in files {
        assert_eq!(actual.remove(path).as_deref(), Some(bytes), "{path}");
    }
    for &(stem, bytes) in copies {
        let prefix = format!("{stem} (conflict ");
        let path = actual
            .iter()
            .find(|(p, value)| p.starts_with(&prefix) && p.ends_with(").md") && *value == bytes)
            .map(|(p, _)| p)
            .ok_or_else(|| format!("missing copy of {stem} in {actual:?}"))?
            .clone();
        assert_eq!(actual.remove(&path).as_deref(), Some(bytes), "{path}");
    }
    assert!(actual.is_empty(), "unexpected files: {actual:?}");
    Ok(())
}

#[test]
fn returning_rename_preserves_edits_at_both_ends() -> Result<()> {
    for destination in [None, Some(b"remote".as_slice()), Some(b"independent")] {
        let (mut world, original) = archived()?;
        world.write(1, "a.md", b"local source edit")?;
        let draft = if let Some(bytes) = destination {
            world.write(1, "b.md", bytes)?;
            let local = world
                .local_snapshot(1)?
                .expect_files(&[("a.md", b"local source edit"), ("b.md", bytes)])?;
            Some((local["b.md"].clone(), bytes))
        } else {
            let before = world.writes();
            world.push(1)?;
            assert_eq!(world.writes(), before);
            None
        };
        world.rename(0, ARCHIVE, "b.md")?;
        world.write(0, "b.md", b"remote")?;
        world.push(0)?;
        world.pull(1)?;
        let mut copies = vec![("b", b"local source edit".as_slice())];
        // A separately created destination has its own history even for identical bytes.
        if let Some(bytes) = destination {
            copies.push(("b", bytes));
        }
        expect_copies(&world, &[("b.md", b"remote")], &copies)?;
        let expected = world.files(1);
        world.push(1)?;
        world.pull_all()?;
        let ids = world.expect_snapshot(&expected)?;
        assert_eq!(ids["b.md"], original);
        if let Some((draft_id, bytes)) = draft {
            let (path, _) = ids
                .iter()
                .find(|(_, id)| **id == draft_id)
                .ok_or("displaced draft lost its history")?;
            assert_ne!(path, "b.md");
            assert_eq!(expected[path], bytes);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn including_the_archived_owner_keeps_its_replacement_and_any_local_edit() -> Result<()> {
    for edited in [None, Some(true), Some(false)] {
        let (mut world, original) = archived()?;
        match edited {
            None => (),
            Some(true) => world.write(1, "a.md", b"local edit")?,
            Some(false) => world.write_unnoticed(1, "a.md", b"local edit"),
        }
        world.write(0, "a.md", b"replacement")?;
        world.push(0)?;
        let replacement = world.verify_store(0)?["a.md"].clone();
        assert_ne!(replacement, original);
        world.pull(1)?;
        // V3 keeps the installed owner until its excluded move can finish.
        assert!(!world.cursors_aligned());
        let current = if edited.is_some() {
            b"local edit".as_slice()
        } else {
            b"base"
        };
        assert_eq!(world.files(1)["a.md"], current);
        world.reopen_excluding(1, &[])?;
        world.pull(1)?;
        let copies = [("Archive/a", b"local edit".as_slice())];
        expect_copies(
            &world,
            &[("a.md", b"replacement"), (ARCHIVE, b"archived")],
            if edited.is_some() { &copies } else { &[] },
        )?;
        let expected = world.files(1);
        world.push(1)?;
        world.pull_all()?;
        let ids = world.expect_snapshot(&expected)?;
        assert_eq!(ids["a.md"], replacement);
        assert_eq!(ids[ARCHIVE], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn rename_replacing_a_deferred_owner_preserves_both_pending_edits() -> Result<()> {
    let (mut world, original) = archived()?;
    world.write(0, "b.md", b"second")?;
    world.push(0)?;
    let second = world.verify_store(0)?["b.md"].clone();
    world.pull(1)?;
    world.write(1, "a.md", b"phone edit A")?;
    world.write(1, "b.md", b"phone edit B")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"replacement")?;
    world.push(0)?;
    world.pull(1)?;
    assert!(!world.cursors_aligned());
    expect_copies(
        &world,
        &[("a.md", b"phone edit A"), ("b.md", b"phone edit B")],
        &[],
    )?;
    world.reopen_excluding(1, &[])?;
    world.pull(1)?;
    expect_copies(
        &world,
        &[("a.md", b"replacement"), (ARCHIVE, b"archived")],
        &[("Archive/a", b"phone edit A"), ("a", b"phone edit B")],
    )?;
    let expected = world.files(1);
    world.push(1)?;
    world.pull_all()?;
    let ids = world.expect_snapshot(&expected)?;
    assert_eq!(ids["a.md"], second);
    assert_eq!(ids[ARCHIVE], original);
    world.expect_stable()?;
    Ok(())
}
