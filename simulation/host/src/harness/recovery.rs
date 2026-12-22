//! Recovery contracts expressed as edits, I/O interruptions and replica state.
//! These run without the random scenario generator or a recorded poll order.
use super::*;

const NOTE: &str = "note.md";
const MOVED: &str = "archive/note.md";

fn published() -> Result<(World, String)> {
    let world = World::new(2, |ready| ready[0])?;
    world.write(0, NOTE, b"initial\n".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let id = world.verify_store(0)?[NOTE].clone();
    Ok((world, id))
}

// A new peer must rebuild the same files from the server. A second sync
// must not create new versions or resurrect an obsolete name.
fn check_replicas(world: &mut World) -> Result<BTreeMap<String, String>> {
    world.pull_all()?;
    let files = world.files(0);
    let ids = world.verify_store(0)?;
    let before = world.cursor();
    let fresh = world.join()?;
    world.pull(fresh)?;
    for peer in 0..=fresh {
        assert_eq!(world.files(peer), files, "peer {peer}");
        assert_eq!(world.verify_store(peer)?, ids, "peer {peer}");
        world.scan(peer)?;
        world.push(peer)?;
        assert_eq!(world.files(peer), files);
        assert_eq!(world.verify_store(peer)?, ids);
    }
    assert_eq!(world.cursor(), before);
    Ok(ids)
}

#[test]
fn a_newer_download_supersedes_an_interrupted_installation() -> Result<()> {
    for fault in [Fault::NetworkError, Fault::WriteError, Fault::AfterWrite] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"intermediate\n".to_vec())?;
        world.push(0)?;
        world.interrupt(1, fault)?;
        world.write(0, NOTE, b"latest\n".to_vec())?;
        world.push(0)?;
        world.reopen(1)?;
        let ids = check_replicas(&mut world)?;
        assert_eq!(ids, BTreeMap::from([(NOTE.into(), id)]));
        assert_eq!(world.files(1)[NOTE], b"latest\n");
    }
    Ok(())
}

#[test]
fn offline_rename_survives_a_lost_notification_and_a_later_save() -> Result<()> {
    for restart_before_scan in [true, false] {
        let (mut world, id) = published()?;
        world
            .clock
            .run(world.devices[0].vault.rename(NOTE, MOVED))?;
        if restart_before_scan {
            world.reopen(0)?;
        }
        // Let sync observe the unchanged bytes at the new name before editing.
        world.scan(0)?;
        world.write(0, MOVED, b"final edit\n".to_vec())?;
        world.push(0)?;
        let ids = check_replicas(&mut world)?;
        assert_eq!(ids, BTreeMap::from([(MOVED.into(), id)]));
        assert_eq!(world.files(1)[MOVED], b"final edit\n");
    }
    Ok(())
}

#[test]
fn deleting_or_moving_a_file_after_a_lost_receipt_survives_restart() -> Result<()> {
    for delete in [true, false] {
        let (mut world, id) = published()?;
        world.rename(0, NOTE, "temporary.md")?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.move_during_upload("temporary.md", MOVED)?;
        if delete {
            world.delete(0, MOVED)?;
        }
        world.reopen(0)?;
        world.scan(0)?;
        world.settle_edits()?;
        let ids = check_replicas(&mut world)?;
        if delete {
            assert!(ids.is_empty());
            assert!(world.files(1).is_empty());
        } else {
            assert_eq!(ids, BTreeMap::from([(MOVED.into(), id)]));
            assert_eq!(world.files(1)[MOVED], b"initial\n");
        }
    }
    Ok(())
}

#[test]
fn an_offline_replacement_cannot_take_the_history_of_a_dispatched_move() -> Result<()> {
    for cut in [Boundary::Upload, Boundary::Commit] {
        let (mut world, id) = published()?;
        world.rename(0, NOTE, MOVED)?;
        world.write(0, MOVED, b"edited\n".to_vec())?;
        world.stop_upload(cut)?;
        world.reopen(0)?;
        world.write(0, NOTE, b"replacement\n".to_vec())?;
        world.scan(0)?;
        world.settle_edits()?;
        let ids = check_replicas(&mut world)?;
        assert_eq!(ids.len(), 2);
        assert_eq!(ids[MOVED], id);
        assert_ne!(ids[NOTE], id);
        let files = world.files(1);
        assert_eq!(files[NOTE], b"replacement\n");
        assert_eq!(files[MOVED], b"edited\n");
    }
    Ok(())
}

#[test]
fn an_append_during_a_scan_reaches_the_other_devices_in_full() -> Result<()> {
    for startup in [false, true] {
        let (mut world, id) = published()?;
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
        assert_eq!(check_replicas(&mut world)?[NOTE], id);
        assert_eq!(world.files(1)[NOTE], latest);
    }
    Ok(())
}

#[test]
fn the_last_save_wins_when_an_interrupted_upload_is_reopened() -> Result<()> {
    for cut in [Boundary::Reading, Boundary::Upload, Boundary::Commit] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"first save".to_vec())?;
        world.stop_upload(cut)?;
        world.reopen(0)?;
        world.devices[0]
            .vault
            .put(NOTE, b"last, longer save".to_vec());
        world.scan(0)?;
        world.settle_edits()?;
        let ids = check_replicas(&mut world)?;
        assert_eq!(ids, BTreeMap::from([(NOTE.into(), id)]));
        assert_eq!(world.files(1)[NOTE], b"last, longer save");
    }
    Ok(())
}

#[test]
fn an_append_after_an_interrupted_download_survives_later_remote_edits() -> Result<()> {
    let (mut world, id) = published()?;
    let installed = b"initial\nfrom server\n";
    world.write(0, NOTE, installed.to_vec())?;
    world.push(0)?;
    world.interrupt(1, Fault::AfterWrite)?;
    assert_eq!(world.files(1)[NOTE], installed);
    world.devices[1]
        .vault
        .put(NOTE, [installed.as_slice(), b"offline\n"].concat());
    // Several rapid updates can share one history interval.
    for suffix in [b"draft\n".as_slice(), b"later\n", b"final\n"] {
        world.write(0, NOTE, [installed.as_slice(), suffix].concat())?;
        world.push(0)?;
    }
    world.reopen(1)?;
    world.pull(1)?;
    world.push(1)?;
    let ids = check_replicas(&mut world)?;
    assert_eq!(ids[NOTE], id);
    let files = world.files(1);
    assert!(files.len() <= 2);
    for bytes in files.values() {
        assert!(bytes.starts_with(installed));
    }
    for line in ["offline", "final"] {
        assert_eq!(
            files
                .values()
                .flat_map(|bytes| std::str::from_utf8(bytes).unwrap().lines())
                .filter(|&l| l == line)
                .count(),
            1
        );
    }
    Ok(())
}

#[test]
fn saving_a_moved_replacement_after_restart_keeps_both_edits() -> Result<()> {
    // A restart interrupts conflict publication. The next save lands
    // before the installation and the conflict copy have durable IDs.
    const MOVED: &str = "new/one.md";
    const MINE: &[u8] = b"mine\nmiddle\nlast\n";
    let mut world = World::new(4, |ready| ready[0])?;
    world.write(0, NOTE, b"first\nmiddle\nlast\n".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let original = world.verify_store(0)?[NOTE].clone();
    world.write(0, NOTE, b"remote\nmiddle\nlast\n".to_vec())?;
    world.write(1, NOTE, MINE.to_vec())?;
    for peer in 0..2 {
        world.rename(peer, NOTE, MOVED)?;
    }
    world.reopen(1)?;
    world.push(0)?;

    let device = &world.devices[1];
    world.clock.run(async {
        let mut pull = std::pin::pin!(device.drain(false));
        device
            .until(Boundary::Published(MOVED), pull.as_mut())
            .await
    })?;
    assert_eq!(world.files(1)[MOVED], b"remote\nmiddle\nlast\n");
    world.reopen(1)?;
    world.devices[1]
        .vault
        .put(MOVED, b"remote\nmiddle\nlast\nthird save\n".to_vec());
    world.pull(1)?;
    world.push(1)?;
    let ids = check_replicas(&mut world)?;
    let files = world.files(0);
    assert_eq!(ids[MOVED], original);
    assert_eq!(files[MOVED], b"remote\nmiddle\nlast\nthird save\n");
    assert_eq!(files.len(), 2);
    let (name, bytes) = files.iter().find(|(p, _)| p.as_str() != MOVED).unwrap();
    assert!(name.ends_with(".md"));
    assert_ne!(ids[name], original);
    assert_eq!(bytes, MINE);
    Ok(())
}

#[test]
fn a_download_retry_does_not_publish_an_unsent_local_note() -> Result<()> {
    for failure in [Fault::NetworkError, Fault::WriteError] {
        let (mut world, id) = published()?;
        world.write(0, NOTE, b"new version".to_vec())?;
        world.push(0)?;
        let revision = world.cursor();
        world.write(1, "draft.md", b"unsent".to_vec())?;
        world.interrupt(1, failure)?;
        assert_eq!(world.files(1)[NOTE], b"initial\n");
        world.retry(1)?;
        assert_eq!(world.files(1)[NOTE], b"new version");
        assert_eq!(world.files(1)["draft.md"], b"unsent");
        assert_eq!(world.cursor(), revision);
        let fresh = world.join()?;
        world.pull(fresh)?;
        assert_eq!(
            world.verify_store(fresh)?,
            BTreeMap::from([(NOTE.into(), id)])
        );
        assert!(world.retry(1).is_err());
    }
    Ok(())
}

#[test]
fn an_upload_retries_the_queued_save_without_a_second_watcher_event() -> Result<()> {
    let (mut world, id) = published()?;
    world.write(0, NOTE, b"edited".to_vec())?;
    let before = world.cursor();
    for request in [Request::Push, Request::Retry] {
        world.interrupt_transfer(0, Fault::NetworkError, request)?;
        assert_eq!(world.cursor(), before);
    }
    world.retry(0)?;
    assert_eq!(world.cursor(), before + 1);
    world.pull(1)?;
    assert_eq!(world.files(1)[NOTE], b"edited");
    assert_eq!(world.verify_store(1)?[NOTE], id);
    assert!(world.retry(0).is_err());
    Ok(())
}
