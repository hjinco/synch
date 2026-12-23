use super::conflict_path;
use sync_simulation_harness::{Fault, Request, World};
use sync_simulation_host::Result;

const NAME: &str = "shared/note.md";
const LEFT: &str = "left.md";
const RIGHT: &str = "right.md";

#[test]
fn simultaneous_creates_preserve_both_contents_on_the_first_sync() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[])?;
    world.write(0, NAME, b"first")?;
    world.write(1, NAME, b"second")?;
    world.sync_together()?;
    let copy = conflict_path(&world)?;
    let ids = world.expect_files(&[(NAME, b"first"), (&copy, b"second")])?;
    assert_ne!(ids[NAME], ids[&copy]);
    assert_eq!(world.writes(), (3, 2, 3));
    world.expect_stable()?;
    Ok(())
}

#[test]
fn published_moves_with_identical_bytes_keep_both_histories() -> Result<()> {
    for first in [0, 1] {
        let mut world = World::pair()?;
        let ids = world.seed(&[(LEFT, b"same"), (RIGHT, b"same")])?;
        world.rename(0, LEFT, NAME)?;
        world.rename(1, RIGHT, NAME)?;
        let before = world.writes();
        world.push(first)?;
        world.push(1 - first)?;
        world.sync_in_order(1 - first, first)?;
        let copy = conflict_path(&world)?;
        let after = world.expect_files(&[(NAME, b"same"), (&copy, b"same")])?;
        assert_eq!(after[NAME], ids[LEFT]);
        assert_eq!(after[&copy], ids[RIGHT]);
        assert_eq!(world.writes(), (before.0 + 3, before.1, before.2 + 3));
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_unsent_move_yields_to_a_published_create_or_move_without_losing_edits() -> Result<()> {
    for create in [true, false] {
        let mut world = World::pair()?;
        let mut initial = vec![(RIGHT, b"B".as_slice())];
        if !create {
            initial.push((LEFT, b"A"));
        }
        let ids = world.seed(&initial)?;
        if create {
            world.write(0, NAME, b"A")?;
        } else {
            world.rename(0, LEFT, NAME)?;
        }
        world.rename(1, RIGHT, NAME)?;
        world.write(1, NAME, b"edited")?;
        world.sync_in_order(0, 1)?;
        let after = world.expect_files(&[(NAME, b"A"), (RIGHT, b"edited")])?;
        assert_eq!(after[RIGHT], ids[RIGHT]);
        if !create {
            assert_eq!(after[NAME], ids[LEFT]);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn unsent_create_survives_an_incoming_move_and_interruption() -> Result<()> {
    for interrupt in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[(LEFT, b"A")])?;
        world.rename(0, LEFT, NAME)?;
        world.write(1, NAME, b"B")?;
        world.push(0)?;
        if interrupt {
            world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 0)?;
            assert_eq!(world.files(1)[LEFT], b"A");
            assert!(world.files(1).values().any(|b| b == b"B"));
        }
        world.sync_in_order(1, 0)?;
        let copy = conflict_path(&world)?;
        let after = world.expect_files(&[(NAME, b"A"), (&copy, b"B")])?;
        assert_eq!(after[NAME], ids[LEFT]);
        assert_ne!(after[&copy], ids[LEFT]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_lost_conflict_rename_receipt_does_not_create_another_copy() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[])?;
    world.write(0, NAME, b"A")?;
    world.write(1, NAME, b"B")?;
    world.push(0)?;
    // The second push observes a cursor gap and pulls the competing file.
    world.interrupt_on(1, Request::Push, Fault::AfterCommit, 1)?;
    assert_eq!(world.cursor(), 3);
    assert_eq!(world.files(0)[NAME], b"A");
    assert_eq!(world.files(1)[NAME], b"B");
    world.sync_in_order(1, 0)?;
    let copy = conflict_path(&world)?;
    world.expect_files(&[(NAME, b"A"), (&copy, b"B")])?;
    // The lost reply is not counted by the client. Check the server cursor.
    assert_eq!(world.cursor(), 3);
    assert_eq!(world.writes().1, 2);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_newer_remote_deletion_cannot_strand_a_displaced_draft() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[(LEFT, b"A")])?;
    world.rename(0, LEFT, NAME)?;
    world.write(1, NAME, b"B")?;
    world.push(0)?;
    world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 0)?;
    let files = world.files(1);
    let copy = files.keys().find(|p| p.contains("(conflict ")).unwrap();
    assert_eq!(files[copy], b"B");
    world.delete(0, NAME)?;
    world.push(0)?;
    world.sync_in_order(1, 0)?;
    world.expect_files(&[(copy, b"B")])?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn preexisting_conflict_name_is_not_overwritten() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[(LEFT, b"A"), (RIGHT, b"B")])?;
    let occupied = format!("shared/note (conflict {}).md", ids[RIGHT]);
    world.write(0, &occupied, b"unrelated")?;
    world.sync_in_order(0, 1)?;
    let prior = world.verify_store(0)?;
    world.rename(0, LEFT, NAME)?;
    world.rename(1, RIGHT, NAME)?;
    world.sync_together()?;
    let files = world.files(0);
    assert_eq!(files[&occupied], b"unrelated");
    let other = files
        .keys()
        .find(|p| p.as_str() != NAME && *p != &occupied)
        .unwrap();
    let after = world.expect_files(&[(NAME, b"A"), (&occupied, b"unrelated"), (other, b"B")])?;
    assert_eq!(after[other], ids[RIGHT]);
    assert_eq!(after[&occupied], prior[&occupied]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn three_simultaneous_creates_leave_one_original_and_two_conflicts() -> Result<()> {
    let mut world = World::replicas(3)?;
    world.seed(&[])?;
    for i in 0..3 {
        world.write(i, NAME, vec![i as u8])?;
    }
    world.sync_together()?;
    let files = world.files(0);
    let mut contents: Vec<_> = files.values().cloned().collect();
    contents.sort();
    assert_eq!(contents, [vec![0], vec![1], vec![2]]);
    assert_eq!(files[NAME], [0]);
    assert_eq!(files.keys().filter(|k| k.contains("(conflict ")).count(), 2);
    world.expect_snapshot(&files)?;
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_reused_source_survives_when_an_unsent_move_loses_its_destination() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[(LEFT, b"A"), (RIGHT, b"B")])?;
    world.rename(0, LEFT, NAME)?;
    world.rename(1, RIGHT, NAME)?;
    world.write(1, NAME, b"edited")?;
    world.write(1, RIGHT, b"new")?;
    world.sync_in_order(0, 1)?;
    let copy = conflict_path(&world)?;
    let after = world.expect_files(&[(NAME, b"A"), (RIGHT, b"new"), (&copy, b"edited")])?;
    assert_eq!(after[NAME], ids[LEFT]);
    assert_eq!(after[&copy], ids[RIGHT]);
    assert_ne!(after[RIGHT], ids[RIGHT]);
    world.expect_stable()?;
    Ok(())
}
