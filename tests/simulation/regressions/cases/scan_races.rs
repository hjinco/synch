use sync_simulation_harness::{ScanEdit, ScanEnd, ScanStage, Watcher, World};
use sync_simulation_host::Result;

#[test]
fn an_inflight_read_cannot_cache_replaced_bytes_with_the_old_stat() -> Result<()> {
    for edit in [
        ScanEdit::SameStat("note.md", b"final"),
        ScanEdit::Replace(".private/tmp", "note.md"),
        ScanEdit::Recreate("note.md", b"final"),
    ] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"base")])?;
        world.write_unnoticed(0, "note.md", b"draft");
        if matches!(edit, ScanEdit::Replace(..)) {
            world.write_unnoticed(0, ".private/tmp", b"final");
        }
        let scanned = world.during_scan(
            0,
            ScanStage::Reading,
            edit,
            Watcher::Missed,
            ScanEnd::Complete,
        )?;
        let expected = &[("note.md", b"final".as_slice())];
        assert_eq!(scanned.expect_files(expected)?, original);
        assert_eq!(scanned.upserts().collect::<Vec<_>>(), ["note.md"]);
        assert_eq!(world.expect_local(0, expected)?, original);
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(expected)?, original);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_delayed_case_only_rename_does_not_queue_a_delete() -> Result<()> {
    for stage in [ScanStage::BeforeCommit, ScanStage::AfterCommit] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"base")])?["note.md"].clone();
        world.write_unnoticed(0, "note.md", b"draft");
        let scanned = world.during_scan(
            0,
            stage,
            ScanEdit::Rename("note.md", "Note.md"),
            Watcher::Delayed,
            ScanEnd::Complete,
        )?;
        assert_eq!(
            scanned.expect_files(&[("note.md", b"draft")])?["note.md"],
            original
        );
        assert!(scanned.deletes().is_empty());
        assert_eq!(
            world.expect_local(0, &[("Note.md", b"draft")])?["Note.md"],
            original
        );
        world.push(0)?;
        world.pull_all()?;
        world.expect_histories(&[("Note.md", b"draft", &original)])?;
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_duplicate_delete_cannot_erase_the_tombstone_or_publish_twice() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("note.md", b"base")])?;
    let before = world.cursor();
    world.write_unnoticed(0, "note.md", b"draft");
    let scanned = world.during_scan(
        0,
        ScanStage::Listing,
        ScanEdit::Delete("note.md"),
        Watcher::Duplicate,
        ScanEnd::Complete,
    )?;
    scanned.expect_files(&[])?;
    assert_eq!(
        scanned.deletes(),
        &std::collections::BTreeSet::from([original["note.md"].clone()])
    );
    assert_eq!(world.local_snapshot(0)?, scanned);
    world.push(0)?;
    world.pull_all()?;
    world.expect_files(&[])?;
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn cancelled_scans_keep_live_drafts_and_restart_rediscovers_edits() -> Result<()> {
    for end in [ScanEnd::Cancel, ScanEnd::Restart] {
        for stage in [
            ScanStage::Listing,
            ScanStage::Reading,
            ScanStage::BeforeCommit,
            ScanStage::AfterCommit,
        ] {
            let mut world = World::pair()?;
            let original = world.seed(&[("note.md", b"base")])?["note.md"].clone();
            world.write(0, "queued.md", b"queued")?;
            let queued = world.local_snapshot(0)?;
            world.write_unnoticed(0, "note.md", b"draft");
            let stopped = world.during_scan(
                0,
                stage,
                ScanEdit::Create("new.md", b"new"),
                Watcher::Missed,
                end,
            )?;
            if stage == ScanStage::AfterCommit {
                assert_eq!(
                    stopped.expect_files(&[("note.md", b"draft"), ("queued.md", b"queued")])?["note.md"],
                    original
                );
                assert_eq!(
                    stopped.upserts().collect::<Vec<_>>(),
                    ["note.md", "queued.md"]
                );
            } else {
                assert_eq!(stopped, queued);
            }
            if end == ScanEnd::Restart {
                assert_eq!(
                    world
                        .local_snapshot(0)?
                        .expect_files(&[("note.md", b"base")])?["note.md"],
                    original
                );
            } else {
                assert_eq!(world.local_snapshot(0)?, stopped);
            }
            assert_eq!(world.files(0)["new.md"], b"new");
            assert_eq!(world.files(1)["note.md"], b"base");
            let expected = &[
                ("note.md", b"draft".as_slice()),
                ("queued.md", b"queued"),
                ("new.md", b"new"),
            ];
            assert!(world.expect_local(0, expected).is_err());
            world.scan(0)?;
            let ids = world.expect_local(0, expected)?;
            assert_eq!(ids["note.md"], original);
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.expect_files(expected)?, ids);
            world.expect_stable()?;
        }
    }
    Ok(())
}

#[test]
fn moving_the_last_file_while_listing_another_page_keeps_its_history() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("z.md", b"last")])?["z.md"].clone();
    let names: Vec<_> = (0..500).map(|i| format!("page/{i}.md")).collect();
    let mut expected = Vec::new();
    for name in &names {
        world.write_unnoticed(0, name, b"page");
        expected.push((name.as_str(), b"page".as_slice()));
    }
    // Refresh the timestamp to force a read of the last listing handle.
    world.write_unnoticed(0, "z.md", b"last");
    let scanned = world.during_scan(
        0,
        ScanStage::NextPage,
        ScanEdit::Rename("z.md", "a.md"),
        Watcher::Concurrent,
        ScanEnd::Complete,
    )?;
    expected.push(("a.md", b"last"));
    assert_eq!(scanned.expect_files(&expected)?["a.md"], original);
    assert!(scanned.deletes().is_empty());
    let ids = world.expect_local(0, &expected)?;
    assert_eq!(ids["a.md"], original);
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.expect_files(&expected)?, ids);
    Ok(())
}
