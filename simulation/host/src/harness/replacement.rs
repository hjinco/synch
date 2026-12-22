//! A local rename takes the name of an earlier deletion. Verify the
//! histories as well as the bytes on existing devices and new joins.
use super::*;

#[test]
fn a_move_onto_a_pending_deletion_preserves_the_moved_history() -> Result<()> {
    for (lost_receipt, edited, pull_first) in [
        (false, false, false),
        (false, true, false),
        (false, true, true),
        (true, false, false),
        (true, true, true),
    ] {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"deleted".to_vec())?;
        world.write(0, "b.md", b"moved".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let before = world.verify_store(0)?;
        world.delete(0, "a.md")?;
        if lost_receipt {
            world.interrupt(0, Fault::AfterCommit)?;
        }
        world.rename(0, "b.md", "a.md")?;
        let expected = if edited {
            world.write(0, "a.md", b"latest".to_vec())?;
            b"latest".as_slice()
        } else {
            b"moved".as_slice()
        };
        world.reopen(0)?;
        if lost_receipt && !pull_first {
            world.clock.run(world.devices[0].scan_with_lookup(false))?;
        }
        if pull_first {
            world.pull(0)?;
        }
        world.push(0)?;
        world.pull_all()?;
        let fresh = world.join()?;
        world.pull(fresh)?;
        for peer in [0, 1, fresh] {
            let ids = world.verify_store(peer).map_err(|e| {
                format!("receipt={lost_receipt} edited={edited} pull={pull_first} peer={peer} {e}")
            })?;
            assert_eq!(ids.len(), 1);
            assert_eq!(
                ids["a.md"], before["b.md"],
                "lost receipt={lost_receipt} edited={edited} pull first={pull_first}"
            );
            assert_eq!(world.files(peer)["a.md"], expected);
        }
        let synced = world.cursor();
        world.scan(0)?;
        world.push(0)?;
        assert_eq!(world.cursor(), synced);
    }
    Ok(())
}

#[test]
fn a_concurrent_change_to_a_deleted_name_preserves_the_other_move() -> Result<()> {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Concurrent {
        Interrupted,
        Rejected,
        RejectedDelete,
        Delete,
        Edit,
        EditSource,
        Move,
        Reused,
        ReusedInterrupted,
    }
    use Concurrent::*;
    for remote in [
        Interrupted,
        Rejected,
        Delete,
        Edit,
        EditSource,
        Move,
        Reused,
        RejectedDelete,
        ReusedInterrupted,
    ] {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"deleted".to_vec())?;
        world.write(0, "b.md", b"moved".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let before = world.verify_store(0)?;
        world.delete(0, "a.md")?;
        if matches!(remote, Rejected | RejectedDelete) {
            world.devices[0]
                .clock
                .1
                .armed
                .set(Some((Fault::NetworkError, 0)));
            assert_eq!(world.push(0), Err(Error::Injected(Fault::NetworkError)));
            world.write(1, "a.md", b"first edit".to_vec())?;
            world.push(1)?;
        }
        world.rename(0, "b.md", "a.md")?;
        if remote != EditSource {
            world.write(0, "a.md", b"latest".to_vec())?;
        }
        if matches!(remote, Reused | ReusedInterrupted) {
            world.write(0, "b.md", b"third".to_vec())?;
        }
        match remote {
            Delete | RejectedDelete => world.delete(1, "a.md")?,
            Edit | Rejected | Interrupted | Reused | ReusedInterrupted => {
                world.write(1, "a.md", b"their change".to_vec())?
            }
            Move => world.rename(1, "a.md", "c.md")?,
            EditSource => world.write(1, "b.md", b"their change".to_vec())?,
        }
        world.push(1)?;
        world.reopen(0)?;
        if matches!(remote, Interrupted | ReusedInterrupted) {
            world.interrupt(0, Fault::AfterWrite)?;
        }
        for _ in 0..3 {
            world.pull_all()?;
            world.push_all()?;
        }
        world.pull_all()?;
        let ids = world
            .verify_store(0)
            .map_err(|e| format!("{remote:?}: {e}"))?;
        assert_eq!(world.verify_store(1)?, ids);
        let files = world.files(0);
        assert_eq!(files, world.files(1));
        let moved = ids
            .iter()
            .find_map(|(name, id)| (id == &before["b.md"]).then_some(name))
            .unwrap();
        if matches!(remote, Reused | ReusedInterrupted) {
            assert_eq!(files["b.md"], b"third");
        }
        if remote == Move {
            assert_eq!(moved, "a.md");
        }
        if remote == EditSource {
            assert_eq!(files[moved], b"their change");
        } else {
            assert_eq!(files[moved], b"latest");
        }
        if matches!(
            remote,
            Edit | Rejected | Interrupted | Reused | ReusedInterrupted | Move
        ) {
            let other = ids
                .iter()
                .find_map(|(name, id)| (id == &before["a.md"]).then_some(name))
                .unwrap();
            assert_eq!(
                files[other],
                if remote != Move {
                    b"their change".as_slice()
                } else {
                    b"deleted"
                }
            );
        }
    }
    Ok(())
}

fn replacing() -> Result<(World, BTreeMap<String, String>)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"deleted".to_vec())?;
    world.write(0, "b.md", b"moved".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let before = world.verify_store(0)?;
    world.delete(0, "a.md")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"latest".to_vec())?;
    Ok((world, before))
}

fn converge(world: &World) -> Result<BTreeMap<String, String>> {
    for _ in 0..4 {
        world.pull_all()?;
        world.push_all()?;
    }
    world.pull_all()?;
    let ids = world.verify_store(0)?;
    assert_eq!(world.verify_store(1)?, ids);
    assert_eq!(world.files(0), world.files(1));
    Ok(ids)
}

#[test]
fn opposite_deletes_and_moves_keep_the_edited_copy() -> Result<()> {
    let (world, before) = replacing()?;
    world.delete(1, "b.md")?;
    world.push(1)?;
    world.rename(1, "a.md", "b.md")?;
    world.push(1)?;
    let ids = converge(&world)?;
    assert_eq!(ids["b.md"], before["a.md"]);
    let files = world.files(0);
    assert_eq!(files["b.md"], b"deleted");
    assert!(files.values().any(|x| x == b"latest"));
    assert_eq!(files.len(), 2);
    Ok(())
}

#[test]
fn an_unobserved_same_stat_edit_survives_a_displaced_move() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.devices[0]
        .vault
        .files
        .borrow_mut()
        .get_mut("a.md")
        .unwrap()
        .bytes = Rc::new(b"edited".to_vec());
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.reopen(0)?;
    assert_eq!(converge(&world)?, before);
    assert_eq!(world.files(0)["b.md"], b"edited");
    Ok(())
}

#[test]
fn a_restarted_displacement_keeps_its_destination_after_another_save() -> Result<()> {
    for tracked in [true, false] {
        let (mut world, before) = replacing()?;
        world.scan(0)?;
        if tracked {
            world.write(0, "b.md", b"third".to_vec())?;
        } else {
            world.devices[0].vault.put("b.md", b"third".to_vec());
        }
        world.write(1, "a.md", b"remote".to_vec())?;
        world.push(1)?;
        world.interrupt(0, Fault::AfterWrite)?;
        let files = world.files(0);
        let name = files.keys().find(|p| p.contains(" (conflict ")).unwrap();
        assert_eq!(files[name], b"latest");
        // Edit without a watcher before the startup scan.
        world.devices[0].vault.put(name, b"later".to_vec());
        world.write(1, "a.md", b"remote again".to_vec())?;
        world.push(1)?;
        let ids = converge(&world)?;
        assert_eq!(ids[name], before["b.md"]);
        assert_eq!(ids["a.md"], before["a.md"]);
        let files = world.files(0);
        assert_eq!(files["b.md"], b"third");
        assert_eq!(files[name], b"later");
        assert_eq!(files["a.md"], b"remote again");
    }
    Ok(())
}

#[test]
fn an_interrupted_capture_recovers_across_newer_remote_heads() -> Result<()> {
    for remote_move in [false, true] {
        let (mut world, before) = replacing()?;
        world.write(1, "a.md", b"remote".to_vec())?;
        world.push(1)?;
        world.devices[0].vault.capture_next_move.set(true);
        world.interrupt(0, Fault::AfterWrite)?;
        assert!(world.files(0).is_empty());
        world.scan(0)?;
        if remote_move {
            world.rename(1, "a.md", "c.md")?;
        } else {
            world.write(1, "a.md", b"newer".to_vec())?;
        }
        world.push(1)?;
        let ids = converge(&world)?;
        let remote_path = if remote_move { "c.md" } else { "a.md" };
        assert_eq!(ids[remote_path], before["a.md"]);
        assert_eq!(ids["b.md"], before["b.md"]);
        let files = world.files(0);
        assert_eq!(files["b.md"], b"latest");
        assert_eq!(
            files[remote_path],
            if remote_move {
                b"remote".as_slice()
            } else {
                b"newer"
            }
        );
    }
    Ok(())
}

#[test]
fn reusing_either_name_cannot_abandon_a_displaced_capture() -> Result<()> {
    for (capture, reuse_from, reuse_to) in [
        (true, false, true),
        (true, true, false),
        (true, true, true),
        (false, true, false),
    ] {
        let (mut world, before) = replacing()?;
        world.write(1, "a.md", b"remote".to_vec())?;
        world.push(1)?;
        world.devices[0].vault.capture_next_move.set(capture);
        world.interrupt(0, Fault::AfterWrite)?;
        if reuse_from {
            world.devices[0].vault.put("a.md", b"new local".to_vec());
        }
        if reuse_to {
            world.devices[0].vault.put("b.md", b"third".to_vec());
        }
        world.scan(0)?;
        let ids = converge(&world)
            .map_err(|e| format!("capture={capture} from={reuse_from} to={reuse_to}: {e}"))?;
        let files = world.files(0);
        let moved = ids
            .iter()
            .find_map(|(name, id)| (id == &before["b.md"]).then_some(name))
            .unwrap();
        assert_eq!(files[moved], b"latest");
        assert!(files.values().any(|bytes| bytes == b"remote"));
        if reuse_from {
            assert!(files.values().any(|bytes| bytes == b"new local"));
        }
        if reuse_to {
            assert_eq!(files["b.md"], b"third");
        }
    }
    Ok(())
}

#[test]
fn a_deletion_after_publication_is_not_treated_as_a_capture() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.clock.run(world.devices[0].vault.remove("b.md"))?;
    let ids = converge(&world)?;
    assert_eq!(ids.len(), 1);
    assert_eq!(ids["a.md"], before["a.md"]);
    assert_eq!(world.files(0)["a.md"], b"remote");
    Ok(())
}

#[test]
fn an_edited_conflict_name_cannot_strand_a_protected_capture() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(0, "b.md", b"third".to_vec())?;
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.devices[0].vault.capture_next_move.set(true);
    world.interrupt(0, Fault::AfterWrite)?;
    let d = &world.devices[0];
    let name = d
        .store
        .local_state("a.md")
        .unwrap()
        .conflict_path()
        .unwrap();
    world.write(0, &name, b"independent".to_vec())?;
    let ids = converge(&world)?;
    let files = world.files(0);
    assert_eq!(files[&name], b"independent");
    assert_eq!(files["b.md"], b"third");
    let moved = ids
        .iter()
        .find_map(|(name, id)| (id == &before["b.md"]).then_some(name))
        .unwrap();
    assert_eq!(files[moved], b"latest");
    Ok(())
}

#[test]
fn editing_the_published_move_and_recreating_its_source_preserves_both() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.devices[0].vault.put("a.md", b"new local".to_vec());
    world.devices[0].vault.put("b.md", b"new moved".to_vec());
    let ids = converge(&world)?;
    assert_eq!(ids["b.md"], before["b.md"]);
    let files = world.files(0);
    assert_eq!(files["b.md"], b"new moved");
    assert!(files.values().any(|b| b == b"new local"));
    assert!(files.values().any(|b| b == b"remote"));
    Ok(())
}

#[test]
fn moving_a_third_file_onto_a_capture_preserves_its_history() -> Result<()> {
    let mut world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"deleted".to_vec())?;
    world.write(0, "b.md", b"moved".to_vec())?;
    world.write(0, "c.md", b"third".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let before = world.verify_store(0)?;
    world.delete(0, "a.md")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"latest".to_vec())?;
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.devices[0].vault.capture_next_move.set(true);
    world.interrupt(0, Fault::AfterWrite)?;
    world.rename(0, "c.md", "b.md")?;
    world.scan(0)?;
    let ids = converge(&world)?;
    assert_eq!(ids["b.md"], before["c.md"]);
    let files = world.files(0);
    assert_eq!(files["b.md"], b"third");
    assert!(files.values().any(|b| b == b"latest"));
    assert!(files.values().any(|b| b == b"remote"));
    Ok(())
}

#[test]
fn renaming_an_interrupted_destination_again_preserves_its_history() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote".to_vec())?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.rename(0, "b.md", "c.md")?;
    world.scan(0)?;
    let ids = converge(&world)?;
    assert_eq!(ids["c.md"], before["b.md"]);
    let files = world.files(0);
    assert_eq!(files["c.md"], b"latest");
    assert_eq!(files["a.md"], b"remote");
    Ok(())
}
