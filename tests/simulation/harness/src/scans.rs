use super::*;

#[test]
fn a_same_size_or_larger_save_during_disk_io_reaches_other_devices() -> Result<()> {
    for bytes in [b"other".as_slice(), b"longer save"] {
        let world = World::pair()?;
        let device = &world.devices[0];
        device.vault.put("a.md", b"first".to_vec());
        world.clock.run(async {
            let mut watcher = std::pin::pin!(device.observe("a.md", Change::Create));
            device.until(Boundary::Reading, watcher.as_mut()).await?;
            device.vault.put("a.md", bytes.to_vec());
            watcher.await
        })?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["a.md"], bytes);
    }
    Ok(())
}

#[test]
fn a_scan_cannot_pair_new_bytes_with_an_old_stat_before_the_watcher_runs() -> Result<()> {
    for save in [Some(b"other".as_slice()), Some(b"longer save"), None] {
        let world = World::pair()?;
        let device = &world.devices[0];
        device.vault.put("a.md", b"first".to_vec());
        world.clock.run(async {
            let mut scan = std::pin::pin!(device.scan());
            device.until(Boundary::Listing, scan.as_mut()).await?;
            if let Some(bytes) = save {
                device.vault.put("a.md", bytes.to_vec());
            } else {
                device.vault.remove("a.md").await?;
            }
            scan.await
        })?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        assert_eq!(world.files(1).get("a.md").map(Vec::as_slice), save);
    }
    Ok(())
}

#[test]
fn a_concurrent_save_does_not_hide_another_new_file_from_the_scan() -> Result<()> {
    let world = World::pair()?;
    let device = &world.devices[0];
    device.vault.put("a.md", b"first".to_vec());
    world.clock.run(async {
        let mut scan = std::pin::pin!(device.scan());
        device.until(Boundary::Listing, scan.as_mut()).await?;
        device.vault.put("a.md", b"after save".to_vec());
        // The production watcher reserves a slot behind the active scan.
        let watcher = device.observe("a.md", Change::Create);
        device.vault.put("b.md", b"new".to_vec());
        let (observed, scanned) = futures_util::future::join(watcher, scan).await;
        match observed {
            Ok(()) | Err(Error::IgnoredEdit) => scanned,
            Err(error) => Err(error),
        }
    })?;
    assert_eq!(world.files(0)["b.md"], b"new");
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    assert_eq!(world.files(1)["b.md"], b"new");
    assert_eq!(
        world.devices[1].vault.file("a.md")?.bytes.as_slice(),
        b"after save"
    );
    Ok(())
}

#[test]
fn a_reopened_device_recovers_a_missed_save_even_if_startup_is_cancelled() -> Result<()> {
    for upload in [false, true] {
        let mut world = World::pair()?;
        world.seed(&[("note.md", b"initial")])?;
        // A save reached disk just before the old session lost its watcher.
        world.devices[0].vault.put("note.md", b"changed".to_vec());
        world.reopen(0)?;
        let device = &world.devices[0];
        world.clock.run(async {
            let mut first = std::pin::pin!(device.sync(upload));
            device.until(Boundary::Listing, first.as_mut()).await
        })?;
        world.clock.run(device.sync(upload))?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["note.md"], b"changed");
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}

#[test]
fn returning_an_untracked_save_with_the_same_stat_keeps_the_verified_edit() -> Result<()> {
    for pending in [true, false] {
        let mut world = World::pair()?;
        world.write(0, "note.md", b"first")?;
        if pending {
            world.interrupt(0, Fault::AfterCommit)?;
            world.pull(1)?;
        } else {
            world.push(0)?;
            world.pull_all()?;
            world.scan(0)?;
            world.reopen(0)?;
        }
        let original = world.verify_store(1)?["note.md"].clone();
        let d = &world.devices[0];
        world.clock.run(d.vault.rename("note.md", "temp.md"))?;
        // A coarse filesystem clock can report the same mtime and size.
        world.save_same_stat_unnoticed(0, "temp.md", b"other")?;
        world.clock.run(d.observe("temp.md", Change::Modify))?;
        world.rename(0, "temp.md", "note.md")?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["note.md"], b"other", "pending={pending}");
        assert_eq!(world.verify_store(1)?["note.md"], original);
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}

#[test]
fn an_append_during_a_scan_reaches_the_other_devices_in_full() -> Result<()> {
    const NOTE: &str = "note.md";
    for startup in [false, true] {
        let mut world = World::pair()?;
        let ids = world.seed(&[(NOTE, b"initial\n")])?;
        world.devices[0]
            .vault
            .put(NOTE, b"initial\nfirst\n".to_vec());
        if startup {
            world.reopen(0)?;
        }
        let latest = b"initial\nfirst\nlast edit is larger\n";
        let d = &world.devices[0];
        world.clock.run(async {
            let mut scan = std::pin::pin!(async {
                if startup {
                    d.sync(false).await
                } else {
                    d.scan().await.map(drop)
                }
            });
            d.until(Boundary::Reading, scan.as_mut()).await?;
            d.vault.put(NOTE, latest.to_vec());
            scan.await
        })?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.expect_files(&[(NOTE, latest)])?, ids);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_missing_scan_boundary_never_applies_an_edit_or_claims_a_hit() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[("note.md", b"unchanged")])?;
    world.scan(0)?;
    let mut activity = ScanActivity::default();
    for stage in [
        ScanStage::Reading,
        ScanStage::ReadComplete,
        ScanStage::NextPage,
        ScanStage::BeforeCommit,
        ScanStage::AfterCommit,
    ] {
        let error = world
            .during_scan_traced(
                0,
                stage,
                ScanEdit::Delete("note.md"),
                Watcher::Concurrent,
                ScanEnd::Restart,
                &mut activity,
            )
            .unwrap_err();
        assert!(
            error.to_string().contains("operation finished before"),
            "{error}"
        );
        assert_eq!(activity, ScanActivity::default());
        world.expect_files(&[("note.md", b"unchanged")])?;
    }
    Ok(())
}

#[test]
fn malformed_editor_actions_leave_the_vault_intact() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[("note.md", b"first"), ("other.md", b"second")])?;
    let before = world.files(0);
    for edit in [
        ScanEdit::Save("missing.md", b"first"),
        ScanEdit::Create("note.md", b"new"),
        ScanEdit::SameStat("note.md", b"longer"),
        ScanEdit::Replace("missing.md", "note.md"),
        ScanEdit::Replace("note.md", "missing.md"),
        ScanEdit::Replace("note.md", "note.md"),
        ScanEdit::Rename("note.md", "other.md"),
        ScanEdit::Recreate("missing.md", b"new"),
        ScanEdit::Delete("missing.md"),
    ] {
        let mut activity = ScanActivity::default();
        assert!(
            world
                .during_scan_traced(
                    0,
                    ScanStage::Listing,
                    edit,
                    Watcher::Concurrent,
                    ScanEnd::Complete,
                    &mut activity
                )
                .is_err()
        );
        assert_eq!(activity.reached, Some(ScanStage::Listing));
        assert_eq!(activity.notifications, 0);
        world.expect_snapshot(&before)?;
    }
    Ok(())
}

#[test]
fn replay_counts_delivered_notifications_not_lost_queue_tickets() -> Result<()> {
    for end in [ScanEnd::Complete, ScanEnd::Cancel, ScanEnd::Restart] {
        for (watcher, delivered, restarted) in [
            (Watcher::Missed, 0, 0),
            (Watcher::Concurrent, 1, 0),
            (Watcher::Delayed, 1, 1),
            (Watcher::Duplicate, 2, 1),
        ] {
            let mut world = World::pair()?;
            world.write_unnoticed(0, "note.md", b"draft");
            let mut activity = ScanActivity::default();
            let stopped = world.during_scan_traced(
                0,
                ScanStage::BeforeCommit,
                ScanEdit::Save("note.md", b"saved"),
                watcher,
                end,
                &mut activity,
            )?;
            let count = if end == ScanEnd::Restart {
                restarted
            } else {
                delivered
            };
            assert_eq!(activity.notifications, count);
            assert_eq!(activity.reached, Some(ScanStage::BeforeCommit));
            assert_eq!(activity.upserts, usize::from(end == ScanEnd::Complete));
            assert_eq!(activity.deletes, 0);
            if count == 0 {
                assert_eq!(world.local_snapshot(0)?, stopped);
            } else if end == ScanEnd::Restart {
                // A modify before the startup scan can be a missed move.
                assert_eq!(world.local_snapshot(0)?, stopped);
                world.push(0)?;
                world.pull_all()?;
                world.expect_files(&[("note.md", b"saved")])?;
            } else {
                world.expect_local(0, &[("note.md", b"saved")])?;
            }
        }
    }
    Ok(())
}

#[test]
fn a_restart_between_scan_transactions_keeps_the_first_batch() -> Result<()> {
    let mut world = World::pair()?;
    let names: Vec<_> = (0..501).map(|i| format!("{i:03}.md")).collect();
    let mut files: Vec<_> = names
        .iter()
        .map(|name| (name.as_str(), b"body".as_slice()))
        .collect();
    for &(path, bytes) in &files {
        world.write_unnoticed(0, path, bytes);
    }
    let stopped = world.during_scan(
        0,
        ScanStage::AfterCommit,
        ScanEdit::Create("extra.md", b"extra"),
        Watcher::Missed,
        ScanEnd::Restart,
    )?;
    let durable = stopped.expect_files(&files[..500])?;
    assert_eq!(stopped.upserts().count(), durable.len());
    assert_eq!(world.local_snapshot(0)?, stopped);
    files.push(("extra.md", b"extra"));
    assert_eq!(world.files(0).len(), files.len());
    assert_eq!(world.cursor(), 0);
    world.scan(0)?;
    let recovered = world.expect_local(0, &files)?;
    for (path, id) in durable {
        assert_eq!(recovered[&path], id);
    }
    Ok(())
}

#[test]
fn an_unindexed_rename_during_cancellation_can_wait_for_a_rescan() -> Result<()> {
    for (end, watcher) in [
        (ScanEnd::Cancel, Watcher::Concurrent),
        (ScanEnd::Restart, Watcher::Delayed),
    ] {
        let mut world = World::pair()?;
        world.write_unnoticed(0, "a.md", b"first");
        let stopped = world.during_scan(
            0,
            ScanStage::Listing,
            ScanEdit::Rename("a.md", "b.md"),
            watcher,
            end,
        )?;
        stopped.expect_files(&[])?;
        assert_eq!(world.local_snapshot(0)?, stopped);
        assert_eq!(world.files(0)["b.md"], b"first");
        world.push(0)?;
        world.pull_all()?;
        world.expect_files(&[("b.md", b"first")])?;
    }
    Ok(())
}

#[test]
fn filtered_notifications_do_not_claim_a_queue_ticket() -> Result<()> {
    for watcher in [Watcher::Concurrent, Watcher::Delayed, Watcher::Duplicate] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("note.md", b"base")])?;
        let mut activity = ScanActivity::default();
        for edit in [
            ScanEdit::Create(".private/tmp", b"private"),
            ScanEdit::Rename(".private/tmp", ".private/new.md"),
        ] {
            let state = world.during_scan_traced(
                0,
                ScanStage::Listing,
                edit,
                watcher,
                ScanEnd::Complete,
                &mut activity,
            )?;
            assert_eq!(state.expect_files(&[("note.md", b"base")])?, ids);
            assert_eq!(activity.notifications, 0);
        }
        assert_eq!(world.files(0)[".private/new.md"], b"private");
    }
    Ok(())
}

#[test]
fn a_visible_race_keeps_an_excluded_draft_until_reinclusion() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("notes/draft.md", b"before"), ("visible.md", b"base")])?;
    world.write(0, "notes/draft.md", b"private")?;
    world.reopen_excluding(0, &["notes"])?;
    world.write_unnoticed(0, "notes/draft.md", b"later");
    let stopped = world.during_scan(
        0,
        ScanStage::Listing,
        ScanEdit::Save("visible.md", b"edited"),
        Watcher::Concurrent,
        ScanEnd::Complete,
    )?;
    assert!(stopped.upserts().any(|p| p == "notes/draft.md"));
    assert_eq!(
        world.expect_local(
            0,
            &[("notes/draft.md", b"private"), ("visible.md", b"edited")]
        )?,
        ids
    );
    world.push(0)?;
    world.pull(1)?;
    assert_eq!(world.files(1)["notes/draft.md"], b"before");
    assert_eq!(world.files(1)["visible.md"], b"edited");
    world.reopen_excluding(0, &[])?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(
        world.expect_files(&[("notes/draft.md", b"later"), ("visible.md", b"edited")])?,
        ids
    );
    Ok(())
}
