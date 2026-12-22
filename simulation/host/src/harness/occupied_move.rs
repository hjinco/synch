//! A confirmed file moves to a path whose last owner did not receive a
//! deletion notification. The move is the only observation pairing them.
use super::*;
use Boundary::Upload;

fn published() -> Result<(World, String, String)> {
    let world = World::pair()?;
    let ids = world.seed(&[("a.md", b"original"), ("c.md", b"incoming")])?;
    let (a, c) = (ids["a.md"].clone(), ids["c.md"].clone());
    Ok((world, a, c))
}

#[test]
fn waiting_for_a_receipt_cannot_hide_the_next_owners_file() -> Result<()> {
    let (world, _, c) = published()?;
    world.write(0, "d.md", b"separate")?;
    world.push(0)?;
    world.pull_all()?;
    let third = world.verify_store(0)?["d.md"].clone();
    world.rename(0, "a.md", "b.md")?;
    world.write(0, "b.md", b"edited")?;
    world.cancel_at(0, Request::Push, Upload)?;
    world.rename(0, "c.md", "x.md")?;
    world.rename(0, "d.md", "c.md")?;
    world.scan(0)?;
    let d = &world.devices[0];
    world.clock.run(d.vault.remove("b.md"))?;
    world.rename(0, "x.md", "b.md")?;
    world.clock.run(d.scan_with_lookup(false))?;
    world.settle_edits(0)?;
    world.pull_all()?;
    let ids = world.verify_store(1)?;
    assert_eq!(ids["c.md"], third);
    assert_eq!(ids["b.md"], c);
    assert_eq!(world.files(1)["c.md"], b"separate");
    assert_eq!(world.files(1)["b.md"], b"incoming");
    assert_eq!(ids.len(), 2);
    assert_eq!(world.verify_store(0)?, ids);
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
        world.scan(0)?;
        world.settle_edits(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[("a.md", b"incoming"), ("d.md", b"original")])?;
        assert_eq!(ids["a.md"], c);
        assert_eq!(ids["d.md"], a);
        world.expect_stable()?;
    }
    Ok(())
}
