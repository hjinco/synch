use sync_simulation_host::{Result, harness::World};

#[test]
fn reconnect_catches_up_on_a_save_missed_while_disconnected() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    let before = world.cursor();
    world.drop_connection(1)?;
    world.write(0, "note.md", b"after")?;
    world.advance_by(150)?;
    assert_eq!(world.cursor(), before + 1);
    assert_eq!(world.files(1)["note.md"], b"before");
    world.run_until_idle()?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}
