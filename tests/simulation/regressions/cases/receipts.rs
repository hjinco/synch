use sync_simulation_harness::{Fault, UploadStage, World};
use sync_simulation_host::Result;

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
fn renaming_over_an_unconfirmed_entry_preserves_the_new_edit() -> Result<()> {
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
        world.sync_once(0)?;
        world.pull_all()?;
        assert_eq!(world.cursor(), before + 1);
        world.expect_files(&[("note.md", b"edited")])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn an_unnoticed_move_or_removal_after_a_lost_metadata_reply_uses_the_accepted_revision()
-> Result<()> {
    for removed in [false, true] {
        let mut world = World::pair()?;
        let id = world.seed(&[("note.md", b"initial")])?["note.md"].clone();
        world.rename(0, "note.md", "intermediate.md")?;
        world.interrupt(0, Fault::AfterCommit)?;
        let before = world.writes();
        if removed {
            world.delete_unnoticed(0, "intermediate.md")?;
        } else {
            world.rename_unnoticed(0, "intermediate.md", "final.md")?;
        }
        world.scan(0)?;
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        if removed {
            world.expect_files(&[])?;
        } else {
            world.expect_histories(&[("final.md", b"initial", &id)])?;
        }
        assert_eq!(world.cursor(), before.0 + 1);
        assert_eq!(world.writes().1, before.1);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_lost_reply_cannot_publish_a_later_save_twice_or_erase_a_peer_edit() -> Result<()> {
    for peer_edit in [false, true] {
        for late_save in [false, true] {
            let mut world = World::pair()?;
            let original = world.seed(&[("note.md", b"initial")])?;
            world.write(0, "note.md", b"submitted")?;
            world.interrupt(0, Fault::AfterCommit)?;
            if late_save {
                world.write_unnoticed(0, "note.md", b"late save");
            }
            if peer_edit {
                world.pull(1)?;
                world.write(1, "note.md", b"peer")?;
                world.push(1)?;
            }
            let before = world.cursor();
            world.reopen(0)?;
            world.pull(0)?;
            if !peer_edit {
                // Receiving the same acknowledgement twice must be harmless.
                world.pull(0)?;
            }
            let expected = if peer_edit {
                b"peer".as_slice()
            } else if late_save {
                b"late save"
            } else {
                b"submitted"
            };
            assert_eq!(world.files(0)["note.md"], expected);
            assert_eq!(world.cursor(), before);
            world.push(0)?;
            world.pull_all()?;
            let ids = if late_save && peer_edit {
                let copy = super::conflict_path(&world)?;
                let ids = world.expect_files(&[("note.md", expected), (&copy, b"late save")])?;
                assert_ne!(ids[&copy], original["note.md"]);
                ids
            } else {
                world.expect_files(&[("note.md", expected)])?
            };
            assert_eq!(ids["note.md"], original["note.md"]);
            assert_eq!(world.cursor(), before + u64::from(late_save));
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn deleting_an_unconfirmed_upload_cannot_erase_a_newer_unseen_edit() -> Result<()> {
    for restart in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"initial")])?;
        world.write(0, "note.md", b"submitted")?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.delete_unnoticed(0, "note.md")?;
        if restart {
            world.reopen(0)?;
        }
        world.scan(0)?;
        world.pull(1)?;
        world.write(1, "note.md", b"newer")?;
        world.push(1)?;
        let (cursor, uploads, commits) = world.writes();
        world.sync_once(0)?;
        assert_eq!(world.writes(), (cursor, uploads, commits + 1));
        assert_eq!(world.expect_files(&[("note.md", b"newer")])?, original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_save_after_an_unconfirmed_delete_starts_new_history_but_a_rename_keeps_it() -> Result<()> {
    for deleted in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"initial")])?;
        let path = if deleted {
            world.delete(0, "note.md")?;
            "note.md"
        } else {
            world.rename(0, "note.md", "moved.md")?;
            "moved.md"
        };
        world.interrupt(0, Fault::AfterCommit)?;
        let before = world.writes();
        world.write_unnoticed(0, path, b"later save");
        world.reopen(0)?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[(path, b"later save")])?;
        assert_eq!(ids[path] == original["note.md"], !deleted);
        assert_eq!(world.cursor(), before.0 + 1);
        assert_eq!(world.writes().1, before.1 + 1);
        world.expect_stable()?;
    }
    Ok(())
}
