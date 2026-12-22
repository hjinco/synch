use sync_simulation_host::{
    Result,
    harness::{Fault, UploadStage, World},
};

#[test]
fn a_late_rename_over_an_abandoned_create_also_publishes_the_new_source() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
    world.write(0, "b.md", b"abandoned")?;
    world.delete_unnoticed(0, "b.md")?;
    world.rename_unnoticed(0, "a.md", "b.md")?;
    world.write_unnoticed(0, "a.md", b"replacement");
    assert!(world.notify_rename(0, "a.md", "b.md")?);
    world.push(0)?;
    world.pull_all()?;
    let ids = world.expect_files(&[("a.md", b"replacement"), ("b.md", b"published")])?;
    assert_eq!(ids["b.md"], original);
    assert_ne!(ids["a.md"], original);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn moving_a_published_file_over_an_abandoned_create_preserves_history() -> Result<()> {
    for (at, draft, edited) in [
        (None, b"old".as_slice(), false),
        (None, b"published", false),
        (Some(UploadStage::Reading), b"old", false),
        (Some(UploadStage::Reading), b"old", true),
        (Some(UploadStage::Upload), b"old", false),
        (Some(UploadStage::Upload), b"old", true),
    ] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
        // The other name disappeared before its create could be
        // sent. Its watcher was lost, so the local draft remains.
        world.write(0, "b.md", draft)?;
        if let Some(at) = at {
            world.cancel_upload(0, at)?;
        }
        let expected = if edited {
            world.write(0, "a.md", b"updated")?;
            b"updated".as_slice()
        } else {
            b"published".as_slice()
        };
        world.delete_unnoticed(0, "b.md")?;
        world.rename(0, "a.md", "b.md")?;
        world.reopen(0)?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[("b.md", expected)])?;
        assert_eq!(ids["b.md"], original, "at={at:?} edited={edited}");
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn renaming_over_an_unconfirmed_entry_defers_to_the_original_receipt() -> Result<()> {
    for deleted in [false, true] {
        let mut world = World::pair()?;
        world.write(0, "note.md", b"first")?;
        if deleted {
            world.push(0)?;
            world.delete(0, "note.md")?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        if !deleted {
            world.rename_with_pending_upload(0, "note.md", "temp.md")?;
        }
        world.write(0, "temp.md", b"edited")?;
        let before = world.cursor();
        world.rename(0, "temp.md", "note.md")?;
        assert_eq!(world.cursor(), before);
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.cursor(), before + 1);
        world.expect_files(&[("note.md", b"edited")])?;
        world.expect_stable()?;
    }
    Ok(())
}
