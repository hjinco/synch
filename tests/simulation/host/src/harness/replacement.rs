//! Precise scan and filesystem states that regular watcher events cannot express.
use super::*;

#[test]
fn a_move_onto_a_deletion_survives_a_scan_without_receipt_lookup() -> Result<()> {
    let mut world = World::pair()?;
    let before = world.seed(&[("a.md", b"deleted"), ("b.md", b"moved")])?;
    world.delete(0, "a.md")?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.rename(0, "b.md", "a.md")?;
    world.reopen(0)?;
    world.clock.run(world.devices[0].scan_with_lookup(false))?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_files(&[("a.md", b"moved")])?;
    assert_eq!(ids["a.md"], before["b.md"]);
    world.expect_stable()?;
    Ok(())
}

fn replacing() -> Result<(World, BTreeMap<String, String>)> {
    let world = World::pair()?;
    let before = world.seed(&[("a.md", b"deleted"), ("b.md", b"moved")])?;
    world.delete(0, "a.md")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"latest")?;
    Ok((world, before))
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
    world.write(1, "a.md", b"remote")?;
    world.push(1)?;
    world.reopen(0)?;
    assert_eq!(world.converge()?, before);
    assert_eq!(world.files(0)["b.md"], b"edited");
    Ok(())
}

#[test]
fn an_interrupted_capture_recovers_across_newer_remote_heads() -> Result<()> {
    for remote_move in [false, true] {
        let (mut world, before) = replacing()?;
        world.write(1, "a.md", b"remote")?;
        world.push(1)?;
        world.devices[0].vault.capture_next_move.set(true);
        world.interrupt(0, Fault::AfterWrite)?;
        assert!(world.files(0).is_empty());
        world.scan(0)?;
        if remote_move {
            world.rename(1, "a.md", "c.md")?;
        } else {
            world.write(1, "a.md", b"newer")?;
        }
        world.push(1)?;
        let ids = world.converge()?;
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
        world.write(1, "a.md", b"remote")?;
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
        let ids = world
            .converge()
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
fn an_edited_conflict_name_cannot_strand_a_protected_capture() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(0, "b.md", b"third")?;
    world.write(1, "a.md", b"remote")?;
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
    world.write(0, &name, b"independent")?;
    let ids = world.converge()?;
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
fn moving_a_third_file_onto_a_capture_preserves_its_history() -> Result<()> {
    let mut world = World::pair()?;
    world.write(0, "a.md", b"deleted")?;
    world.write(0, "b.md", b"moved")?;
    world.write(0, "c.md", b"third")?;
    world.push(0)?;
    world.pull_all()?;
    let before = world.verify_store(0)?;
    world.delete(0, "a.md")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"latest")?;
    world.write(1, "a.md", b"remote")?;
    world.push(1)?;
    world.devices[0].vault.capture_next_move.set(true);
    world.interrupt(0, Fault::AfterWrite)?;
    world.rename(0, "c.md", "b.md")?;
    world.scan(0)?;
    let ids = world.converge()?;
    assert_eq!(ids["b.md"], before["c.md"]);
    let files = world.files(0);
    assert_eq!(files["b.md"], b"third");
    assert!(files.values().any(|b| b == b"latest"));
    assert!(files.values().any(|b| b == b"remote"));
    Ok(())
}
