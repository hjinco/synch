//! A confirmed file moves to a path whose last owner did not receive a
//! deletion notification. The move is the only observation pairing them.
use super::interrupted_moves::stop_upload_at;
use super::*;
use sync_vault_store::UploadPhase::{Committing, Sending};

fn published() -> Result<(World, String, String)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"original".to_vec())?;
    world.write(0, "c.md", b"incoming".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.verify_store(0)?;
    let (a, c) = (ids["a.md"].clone(), ids["c.md"].clone());
    Ok((world, a, c))
}

fn converge(world: &mut World, path: &str, id: &str) -> Result<()> {
    world.scan(0)?;
    if let Err(error) = world.push(0) {
        assert_eq!(error, "Upload source changed");
    }
    world.scan(0)?;
    world.push(0)?;
    world.pull_all()?;
    let fresh = world.join()?;
    world.pull(fresh)?;
    for peer in [0, 1, fresh] {
        let ids = world.verify_store(peer)?;
        assert_eq!(ids[path], id);
        assert_eq!(world.files(peer)[path], b"incoming");
        assert!(!ids.contains_key("c.md"));
    }
    Ok(())
}

#[test]
fn a_published_file_keeps_history_when_the_old_owner_moved_or_disappeared() -> Result<()> {
    for moved in [false, true] {
        let (mut world, a, c) = published()?;
        let d = &world.devices[0];
        if moved {
            world.clock.run(d.vault.rename("a.md", "d.md"))?;
        } else {
            world.clock.run(d.vault.remove("a.md"))?;
        }
        world.rename(0, "c.md", "a.md")?;
        converge(&mut world, "a.md", &c)?;
        if moved {
            assert_eq!(world.verify_store(1)?["d.md"], a);
            assert_eq!(world.files(1)["d.md"], b"original");
        } else {
            assert_eq!(world.files(1).len(), 1);
        }
    }
    Ok(())
}

#[test]
fn a_published_file_waits_for_the_old_owners_receipt() -> Result<()> {
    for phase in [Sending, Committing] {
        let (mut world, _, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited".to_vec())?;
        stop_upload_at(&world, phase)?;
        world.clock.run(world.devices[0].vault.remove("b.md"))?;
        world.rename(0, "c.md", "b.md")?;
        converge(&mut world, "b.md", &c)?;
        assert_eq!(world.files(1).len(), 1);
    }
    Ok(())
}

#[test]
fn a_recreated_file_can_move_back_over_an_unconfirmed_rename() -> Result<()> {
    for edited in [false, true] {
        let (mut world, _, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited".to_vec())?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        world.clock.run(world.devices[0].vault.remove("b.md"))?;
        world.rename(0, "c.md", "b.md")?;
        converge(&mut world, "b.md", &c)?;
        assert_eq!(world.files(1).len(), 1);
    }
    Ok(())
}

#[test]
fn a_missing_move_of_the_occupant_survives_its_own_receipt() -> Result<()> {
    for accepted in [false, true] {
        let (mut world, a, c) = published()?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited".to_vec())?;
        if accepted {
            world.interrupt(0, Fault::AfterCommit)?;
        } else {
            stop_upload_at(&world, Sending)?;
        }
        world
            .clock
            .run(world.devices[0].vault.rename("b.md", "d.md"))?;
        world.rename(0, "c.md", "b.md")?;
        converge(&mut world, "b.md", &c)?;
        assert_eq!(world.verify_store(1)?["d.md"], a);
        assert_eq!(world.files(1)["d.md"], b"edited");
    }
    Ok(())
}

#[test]
fn the_occupant_cannot_take_a_new_save_or_another_rename() -> Result<()> {
    for moved in [false, true] {
        let (world, _, c) = published()?;
        world.clock.run(world.devices[0].vault.remove("a.md"))?;
        world.rename(0, "c.md", "a.md")?;
        world.write(0, "a.md", b"latest".to_vec())?;
        let path = if moved {
            world.rename(0, "a.md", "d.md")?;
            "d.md"
        } else {
            "a.md"
        };
        world.scan(0)?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.verify_store(1)?[path], c);
        assert_eq!(world.files(1)[path], b"latest");
    }
    Ok(())
}

#[test]
fn waiting_for_a_receipt_cannot_hide_the_next_owners_file() -> Result<()> {
    let (world, _, c) = published()?;
    world.write(0, "d.md", b"separate".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let third = world.verify_store(0)?["d.md"].clone();
    world.rename(0, "a.md", "b.md")?;
    world.write(0, "b.md", b"edited".to_vec())?;
    stop_upload_at(&world, Sending)?;
    world.rename(0, "c.md", "x.md")?;
    world.rename(0, "d.md", "c.md")?;
    world.scan(0)?;
    let d = &world.devices[0];
    world.clock.run(d.vault.remove("b.md"))?;
    world.rename(0, "x.md", "b.md")?;
    world.clock.run(d.scan_with_lookup(false))?;
    assert_eq!(d.store.local_state("c.md").unwrap().entry_id, third);
    assert_eq!(d.store.local_state("x.md").unwrap().entry_id, c);
    Ok(())
}

#[test]
fn two_missed_deletions_cannot_detach_a_chain_of_moves() -> Result<()> {
    for via_empty_name in [false, true] {
        let (mut world, _, c) = published()?;
        world.write(0, "d.md", b"third".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let d = &world.devices[0];
        world.clock.run(d.vault.remove("a.md"))?;
        world.clock.run(d.vault.remove("d.md"))?;
        world.rename(0, "c.md", "a.md")?;
        if via_empty_name {
            world.rename(0, "a.md", "x.md")?;
            world.rename(0, "x.md", "d.md")?;
        } else {
            world.rename(0, "a.md", "d.md")?;
        }
        converge(&mut world, "d.md", &c)?;
        assert_eq!(world.files(1).len(), 1);
    }
    Ok(())
}

#[test]
fn deleting_the_incoming_file_does_not_delete_the_moved_occupant() -> Result<()> {
    let (world, a, _) = published()?;
    world
        .clock
        .run(world.devices[0].vault.rename("a.md", "d.md"))?;
    world.rename(0, "c.md", "a.md")?;
    world.delete(0, "a.md")?;
    world.scan(0)?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.verify_store(1)?["d.md"], a);
    assert_eq!(world.files(1).len(), 1);
    Ok(())
}

#[test]
fn an_unreadable_name_cannot_split_the_handoff_between_two_published_files() -> Result<()> {
    for deferred in ["d.md", "a.md"] {
        let (mut world, a, c) = published()?;
        let d = &world.devices[0];
        world.clock.run(d.vault.rename("a.md", "d.md"))?;
        world.rename(0, "c.md", "a.md")?;
        world.clock.run(d.scan_deferring(deferred))?;
        converge(&mut world, "a.md", &c)?;
        assert_eq!(world.verify_store(1)?["d.md"], a);
    }
    Ok(())
}
