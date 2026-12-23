//! The scan can finish while the rename watcher waits for admission.
use super::*;

fn notify(world: &World, destination: &str, included: bool) -> Result<()> {
    let outcome = world.clock.run(world.devices[0].observe(
        destination,
        Change::Rename {
            old_path: "a.md".into(),
            from_included: included,
            has_file: true,
        },
    ));
    match outcome {
        Err(Error::IgnoredEdit) => Ok(()),
        other => other,
    }
}

#[test]
fn a_delayed_watcher_cannot_attach_history_to_an_independent_draft() -> Result<()> {
    for (same_scan, ambiguous, included) in [
        (false, false, true),
        (true, true, true),
        (true, false, false),
    ] {
        let world = World::pair()?;
        let original = world.seed(&[("a.md", b"before")])?["a.md"].clone();
        world.delete_unnoticed(0, "a.md")?;
        if !same_scan {
            world.scan(0)?;
        }
        if ambiguous {
            world.write_unnoticed(0, "c.md", b"actual edited move");
        }
        world.write_unnoticed(0, "b.md", b"independent");
        world.scan(0)?;
        notify(&world, "b.md", included)?;
        world.push(0)?;
        world.pull_all()?;
        assert_ne!(world.verify_store(1)?["b.md"], original);
        let files = world.files(1);
        assert_eq!(files["b.md"], b"independent");
        if ambiguous {
            assert_eq!(files["c.md"], b"actual edited move");
        }
        assert_eq!(files.len(), if ambiguous { 2 } else { 1 });
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}
