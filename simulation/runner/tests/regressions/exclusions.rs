use sync_simulation_host::{Result, harness::World};

#[test]
fn the_watcher_and_manual_scan_keep_excluded_files_local() -> Result<()> {
    let world = World::pair()?;
    world.seed(&[])?;
    world.start_watching()?;
    let before = world.writes();
    for path in [".private/secret.md", "file.bin", ".obsidian/app.json"] {
        world.write_online(0, path, b"private")?;
        assert_eq!(world.writes(), before);
        world.manual_sync(0)?;
        assert_eq!(world.writes(), before);
        assert_eq!(world.files(0)[path], b"private");
        assert!(world.files(1).is_empty());
    }
    world.write_online(0, "public.md", b"shared")?;
    assert_eq!(world.files(1).len(), 1);
    assert_eq!(world.files(1)["public.md"], b"shared");
    Ok(())
}
