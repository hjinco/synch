//! A confirmed file moves to a path whose last owner did not receive a
//! deletion notification. The move is the only observation pairing them.
use sync_simulation_harness::{
    Fault,
    UploadStage::{Commit, Upload},
    World,
};
use sync_simulation_host::Result;

fn published() -> Result<(World, String, String)> {
    let world = World::pair()?;
    let ids = world.seed(&[("a.md", b"original"), ("c.md", b"incoming")])?;
    let (a, c) = (ids["a.md"].clone(), ids["c.md"].clone());
    Ok((world, a, c))
}

fn sync_after_move(world: &World) -> Result<()> {
    world.scan(0)?;
    world.settle_edits(0)?;
    world.pull_all()
}

#[test]
fn a_published_file_keeps_history_when_the_old_owner_moved_or_disappeared() -> Result<()> {
    for moved in [false, true] {
        let (mut world, a, c) = published()?;
        if moved {
            world.rename_unnoticed(0, "a.md", "d.md")?;
        } else {
            world.delete_unnoticed(0, "a.md")?;
        }
        world.rename(0, "c.md", "a.md")?;
        sync_after_move(&world)?;
        let mut expected = vec![("a.md", b"incoming".as_slice())];
        if moved {
            expected.push(("d.md", b"original"));
        }
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids["a.md"], c);
        if moved {
            assert_eq!(ids["d.md"], a);
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_published_file_waits_for_the_old_owners_receipt() -> Result<()> {
    for at in [Upload, Commit] {
        let (mut world, _, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited")?;
        world.cancel_upload(0, at)?;
        world.delete_unnoticed(0, "b.md")?;
        world.rename(0, "c.md", "b.md")?;
        sync_after_move(&world)?;
        assert_eq!(world.expect_files(&[("b.md", b"incoming")])?["b.md"], c);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_recreated_file_can_move_back_over_an_unconfirmed_rename() -> Result<()> {
    for edited in [false, true] {
        let (mut world, a, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited")?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        world.delete_unnoticed(0, "b.md")?;
        world.rename(0, "c.md", "b.md")?;
        sync_after_move(&world)?;
        if edited {
            let copy = super::conflict_path(&world)?;
            world.expect_histories(&[("b.md", b"edited", &a), (&copy, b"incoming", &c)])?;
        } else {
            world.expect_histories(&[("b.md", b"incoming", &c)])?;
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_missing_move_of_the_occupant_survives_its_own_receipt() -> Result<()> {
    for accepted in [false, true] {
        let (mut world, a, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited")?;
        if accepted {
            world.interrupt(0, Fault::AfterCommit)?;
        } else {
            world.cancel_upload(0, Upload)?;
        }
        world.rename_unnoticed(0, "b.md", "d.md")?;
        world.rename(0, "c.md", "b.md")?;
        sync_after_move(&world)?;
        if accepted {
            world.expect_histories(&[("b.md", b"edited", &a), ("c.md", b"incoming", &c)])?;
        } else {
            world.expect_histories(&[("b.md", b"incoming", &c), ("d.md", b"edited", &a)])?;
        }
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn the_occupant_cannot_take_a_new_save_or_another_rename() -> Result<()> {
    for moved in [false, true] {
        let (mut world, _, c) = published()?;
        world.delete_unnoticed(0, "a.md")?;
        world.rename(0, "c.md", "a.md")?;
        world.write(0, "a.md", b"latest")?;
        let path = if moved {
            world.rename(0, "a.md", "d.md")?;
            "d.md"
        } else {
            "a.md"
        };
        world.scan(0)?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(&[(path, b"latest")])?[path], c);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn two_missed_deletions_cannot_detach_a_chain_of_moves() -> Result<()> {
    for via_empty_name in [false, true] {
        let (mut world, _, c) = published()?;
        world.write(0, "d.md", b"third")?;
        world.push(0)?;
        world.pull_all()?;
        world.delete_unnoticed(0, "a.md")?;
        world.delete_unnoticed(0, "d.md")?;
        world.rename(0, "c.md", "a.md")?;
        if via_empty_name {
            world.rename(0, "a.md", "x.md")?;
            world.rename(0, "x.md", "d.md")?;
        } else {
            world.rename(0, "a.md", "d.md")?;
        }
        sync_after_move(&world)?;
        assert_eq!(world.expect_files(&[("d.md", b"incoming")])?["d.md"], c);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn deleting_the_incoming_file_does_not_delete_the_moved_occupant() -> Result<()> {
    let (mut world, a, _) = published()?;
    world.rename_unnoticed(0, "a.md", "d.md")?;
    world.rename(0, "c.md", "a.md")?;
    world.delete(0, "a.md")?;
    world.scan(0)?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.expect_files(&[("d.md", b"original")])?["d.md"], a);
    world.expect_stable()?;
    Ok(())
}
