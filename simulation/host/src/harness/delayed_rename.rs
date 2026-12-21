//! The scan can finish while the rename watcher waits for admission.
use super::*;

fn published() -> Result<(World, String)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"before".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let original = world.verify_store(0)?["a.md"].clone();
    Ok((world, original))
}

fn notify(world: &World, destination: &str, included: bool) -> Result<()> {
    world.clock.run(world.devices[0].observe(
        destination,
        Change::Rename {
            old_path: "a.md".into(),
            from_included: included,
            has_file: true,
        },
    ))
}

#[test]
fn a_rename_arriving_after_the_scan_rejoins_the_edited_file() -> Result<()> {
    for second_scan in [false, true] {
        let (mut world, original) = published()?;
        let d = &world.devices[0];
        d.vault.put("a.md", b"after".to_vec());
        world.clock.run(d.vault.rename("a.md", "b.md"))?;
        world.scan(0)?;
        let draft = d.store.local_state("b.md").unwrap();
        assert_ne!(draft.entry_id, original);
        assert_eq!(draft.base.revision, 0);
        if second_scan {
            d.vault.put("unrelated.md", b"other".to_vec());
            world.scan(0)?;
        }
        notify(&world, "b.md", true)?;
        world.reopen(0)?;
        world.push(0)?;
        world.pull_all()?;
        let fresh = world.join()?;
        world.pull(fresh)?;
        for peer in [0, 1, fresh] {
            let ids = world.verify_store(peer)?;
            assert_eq!(ids.len(), if second_scan { 2 } else { 1 });
            assert_eq!(ids["b.md"], original);
            let files = world.files(peer);
            assert_eq!(files["b.md"], b"after");
            if second_scan {
                assert_eq!(files["unrelated.md"], b"other");
            }
        }
    }
    Ok(())
}

#[test]
fn a_delayed_watcher_cannot_attach_history_to_an_independent_draft() -> Result<()> {
    for (same_scan, ambiguous, included) in [
        (false, false, true),
        (true, true, true),
        (true, false, false),
    ] {
        let (world, original) = published()?;
        let d = &world.devices[0];
        world.clock.run(d.vault.remove("a.md"))?;
        if !same_scan {
            world.scan(0)?;
        }
        if ambiguous {
            d.vault.put("c.md", b"actual edited move".to_vec());
        }
        d.vault.put("b.md", b"independent".to_vec());
        world.scan(0)?;
        let draft = d.store.local_state("b.md").unwrap();
        assert_eq!(
            notify(&world, "b.md", included).err().as_deref(),
            Some("Local edit was ignored")
        );
        assert_eq!(d.store.local_state("b.md"), Some(draft));
        world.push(0)?;
        world.pull_all()?;
        assert_ne!(world.verify_store(1)?["b.md"], original);
        assert_eq!(world.files(1)["b.md"], b"independent");
    }
    Ok(())
}

#[test]
fn a_later_move_of_the_scanned_draft_is_not_the_original_rename() -> Result<()> {
    let (world, original) = published()?;
    let d = &world.devices[0];
    world.clock.run(d.vault.rename("a.md", "c.md"))?;
    world.clock.run(d.vault.remove("c.md"))?;
    d.vault.put("b.md", b"third".to_vec());
    world.scan(0)?;
    world.rename(0, "b.md", "c.md")?;
    let draft = d.store.local_state("c.md").unwrap();
    assert_eq!(
        notify(&world, "c.md", true).err().as_deref(),
        Some("Local edit was ignored")
    );
    assert_eq!(d.store.local_state("c.md"), Some(draft));
    world.push(0)?;
    world.pull_all()?;
    assert_ne!(world.verify_store(1)?["c.md"], original);
    assert_eq!(world.files(1)["c.md"], b"third");
    Ok(())
}
