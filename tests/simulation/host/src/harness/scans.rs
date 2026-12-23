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
        d.vault.files.borrow_mut().get_mut("temp.md").unwrap().bytes = Rc::new(b"other".to_vec());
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
