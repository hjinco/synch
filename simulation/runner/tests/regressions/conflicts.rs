use super::conflict_path;
use sync_simulation_host::{
    Result,
    harness::{Fault, World},
};

const NOTE: &str = "note.md";
const MOVED: &str = "archive/moved.md";
const BASE: &[u8] = b"a\nb\nc\n";
const LOCAL: &[u8] = b"mine\nb\nc\n";
const REMOTE: &[u8] = b"a\nb\ntheirs\n";
const OVERLAP: &[u8] = b"theirs\nb\nc\n";
const MERGED: &[u8] = b"mine\nb\ntheirs\n";

// The server starts keeping versions on the first update. Publish the
// common text as a revision so either device can merge against it.
fn publish_base(world: &World) -> Result<String> {
    let id = world.seed(&[(NOTE, b"draft\n")])?[NOTE].clone();
    world.write(0, NOTE, BASE)?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.expect_files(&[(NOTE, BASE)])?[NOTE], id);
    Ok(id)
}

/// Both devices edit offline. Either editor can also move the note.
fn edit_and_move(world: &World, mover: usize, to: &str) -> Result<String> {
    let id = publish_base(world)?;
    world.write(0, NOTE, LOCAL)?;
    world.write(1, NOTE, REMOTE)?;
    world.rename(mover, NOTE, to)?;
    world.push(1)?;
    Ok(id)
}

#[test]
fn nonoverlapping_edits_merge_at_the_selected_name_before_applying_conflict_policy() -> Result<()> {
    for mover in [0, 1] {
        for prefer_remote in [false, true] {
            let mut world = World::pair()?;
            let original = edit_and_move(&world, mover, MOVED)?;
            world.set_prefer_remote(0, prefer_remote)?;
            let before = world.writes();
            world.pull(0)?;
            assert_eq!(
                world.files(0)[MOVED],
                MERGED,
                "mover={mover}, prefer_remote={prefer_remote}"
            );
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.cursor(), before.0 + 1);
            assert_eq!(world.stale_rejections(), 0);
            assert_eq!(world.writes().1, before.1 + 1);
            let ids = world.expect_files(&[(MOVED, MERGED)])?;
            assert_eq!(ids[MOVED], original);
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn moving_to_txt_keeps_nonoverlapping_edits_separate_in_either_order() -> Result<()> {
    let moved = "archive/moved.txt";
    for mover in [0, 1] {
        let mut world = World::pair_with_other_files()?;
        let original = edit_and_move(&world, mover, moved)?;
        world.pull(0)?;
        let copy = conflict_path(&world)?;
        let incoming = if mover == 1 { moved } else { NOTE };
        assert_eq!(world.files(0)[incoming], REMOTE);
        assert_eq!(world.files(0)[&copy], LOCAL);
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(incoming, REMOTE), (&copy, LOCAL)])?;
        assert_eq!(ids[incoming], original);
        assert_ne!(ids[&copy], original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn only_overlapping_edits_use_the_device_conflict_policy() -> Result<()> {
    for prefer_remote in [false, true] {
        for overlap in [false, true] {
            let mut world = World::pair()?;
            let original = publish_base(&world)?;
            let incoming = if overlap { OVERLAP } else { REMOTE };
            world.write(0, NOTE, LOCAL)?;
            world.write(1, NOTE, incoming)?;
            world.push(1)?;
            world.set_prefer_remote(0, prefer_remote)?;
            world.reopen(0)?;
            let before = world.cursor();
            world.pull(0)?;
            let expected = if overlap { incoming } else { MERGED };
            assert_eq!(world.files(0)[NOTE], expected);
            world.push(0)?;
            world.pull_all()?;
            let ids = if overlap && !prefer_remote {
                let copy = conflict_path(&world)?;
                let ids = world.expect_files(&[(NOTE, expected), (&copy, LOCAL)])?;
                assert_ne!(ids[&copy], original);
                ids
            } else {
                world.expect_files(&[(NOTE, expected)])?
            };
            assert_eq!(ids[NOTE], original);
            assert_eq!(
                world.cursor(),
                before + u64::from(!overlap || !prefer_remote)
            );
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn a_remote_deletion_respects_the_device_policy_for_local_moves_and_edits() -> Result<()> {
    for prefer_remote in [false, true] {
        for moved in [false, true] {
            let mut world = World::pair()?;
            let original = world.seed(&[(NOTE, BASE)])?;
            let bytes = if moved {
                world.rename(0, NOTE, MOVED)?;
                BASE
            } else {
                world.write(0, NOTE, LOCAL)?;
                LOCAL
            };
            world.delete(1, NOTE)?;
            world.push(1)?;
            world.set_prefer_remote(0, prefer_remote)?;
            let before = world.writes();
            world.pull(0)?;
            assert_eq!(world.files(0).is_empty(), prefer_remote, "moved={moved}");
            world.push(0)?;
            world.pull_all()?;
            if prefer_remote {
                world.expect_files(&[])?;
                assert_eq!(world.writes(), before);
            } else {
                let copy = conflict_path(&world)?;
                let ids = world.expect_files(&[(&copy, bytes)])?;
                assert_ne!(ids[&copy], original[NOTE]);
                assert_eq!(world.cursor(), before.0 + 1);
            }
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn identical_edits_publish_only_the_local_rename_without_uploading_the_note_again() -> Result<()> {
    for prefer_remote in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        world.rename(0, NOTE, MOVED)?;
        world.write(1, NOTE, LOCAL)?;
        world.push(1)?;
        let before = world.writes();
        world.set_prefer_remote(0, prefer_remote)?;
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(MOVED, LOCAL)])?;
        assert_eq!(ids[MOVED], original[NOTE]);
        assert_eq!(world.writes().1, before.1);
        assert_eq!(world.cursor(), before.0 + 1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_conflict_at_the_same_destination_survives_restart_after_the_remote_write() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[(NOTE, BASE)])?;
    for (peer, bytes) in [(0, LOCAL), (1, OVERLAP)] {
        world.rename(peer, NOTE, MOVED)?;
        world.write(peer, MOVED, bytes)?;
    }
    world.push(1)?;
    let before = world.cursor();
    world.cancel_after_install(0, MOVED)?;
    world.reopen(0)?;
    let copy = conflict_path(&world)?;
    assert_eq!(world.files(0)[MOVED], OVERLAP);
    assert_eq!(world.files(0)[&copy], LOCAL);

    world.sync_in_order(0, 1)?;
    let ids = world.expect_files(&[(MOVED, OVERLAP), (&copy, LOCAL)])?;
    assert_eq!(ids[MOVED], original[NOTE]);
    assert_ne!(ids[&copy], original[NOTE]);
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_interrupted_conflict_publishes_the_local_edit_once_with_new_history() -> Result<()> {
    for deleted in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[(NOTE, BASE)])?;
        world.write(0, NOTE, LOCAL)?;
        if deleted {
            world.delete(1, NOTE)?;
        } else {
            world.write(1, NOTE, OVERLAP)?;
        }
        world.push(1)?;
        let before = world.cursor();
        if deleted {
            world.interrupt(0, Fault::AfterWrite)?;
        } else {
            world.cancel_after_install(0, NOTE)?;
            world.reopen(0)?;
        }
        let copy = conflict_path(&world)?;
        assert_eq!(world.files(0)[&copy], LOCAL);
        assert_eq!(world.cursor(), before);

        world.sync_in_order(0, 1)?;
        let mut expected = vec![(copy.as_str(), LOCAL)];
        if !deleted {
            expected.push((NOTE, OVERLAP));
        }
        let ids = world.expect_files(&expected)?;
        assert_ne!(ids[&copy], original[NOTE]);
        if !deleted {
            assert_eq!(ids[NOTE], original[NOTE]);
        }
        assert_eq!(world.cursor(), before + 1);
        world.expect_stable()?;
    }
    Ok(())
}
