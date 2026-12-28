use super::*;
use sync_content::{ContentRef, Operation, v3::Revision};
use sync_runtime::transfer::v3::{FileSource, FileTarget, Worker};

fn move_revision(device: &Device, delete: bool) -> Revision {
    Revision {
        entry_id: device.next_id(),
        revision: 2,
        op: if delete {
            Operation::Delete
        } else {
            Operation::Upsert
        },
        content_ref: (!delete).then(|| ContentRef::Block(device.next_id())),
    }
}

fn admitted(device: &Device, limit: u64) -> Result<Device> {
    let grant = device.clock.run(device.budget.request_bounded(limit))?;
    let mut reader = device.for_grant(&grant);
    reader.limit_verification(limit);
    Ok(reader)
}

#[test]
fn a_save_during_a_checked_move_never_leaves_the_source_path() -> Result<()> {
    let world = World::pair()?;
    let d = &admitted(&world.devices[0], 3)?;
    let hash = sync_simulation_host::digest(b"old");
    for to in [Some("copy.md"), None] {
        let mut outcomes = [false; 2];
        for delay in 0..10 {
            d.vault.files.borrow_mut().clear();
            d.vault.put("a.md", b"old".to_vec());
            let revision = move_revision(d, to.is_none());
            let edit = async {
                for _ in 0..delay {
                    world.clock.stat().await;
                }
                d.vault.put("a.md", b"new".to_vec());
                // An already invalidated move must leave the next write fault armed.
                d.faults().arm(Fault::WriteError, 0);
            };
            let (moved, ()) = world.clock.run(futures_util::future::join(
                d.move_checked("a.md", to, &hash, revision),
                edit,
            ));
            assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"new");
            assert_eq!(d.faults().disarm(), Some((Fault::WriteError, 0)));
            let moved = moved?;
            outcomes[usize::from(moved)] = true;
            if let Some(to) = to {
                assert_eq!(
                    d.vault.file(to).ok().map(|f| f.bytes),
                    moved.then(|| Rc::new(b"old".to_vec()))
                );
            }
        }
        assert_eq!(
            outcomes,
            [true, true],
            "exercise saves on both sides of the move"
        );
    }
    Ok(())
}

#[test]
fn a_capture_is_bound_to_its_revision_and_never_overwrites_a_new_file() -> Result<()> {
    let mut world = World::pair()?;
    let d = admitted(&world.devices[0], 3)?;
    let hash = sync_simulation_host::digest(b"old");
    let revision = move_revision(&d, false);
    d.vault.put("a.md", b"old".to_vec());
    d.vault.put("b.md", b"occupied".to_vec());
    assert!(
        !world
            .clock
            .run(d.move_checked("a.md", Some("b.md"), &hash, revision))?
    );
    assert_eq!(d.vault.file("b.md")?.bytes.as_slice(), b"occupied");
    assert!(
        world
            .clock
            .run(d.move_checked("a.md", None, &hash, revision))?
    );
    drop(d);
    world.reopen(0)?;
    let d = admitted(&world.devices[0], 3)?;
    assert!(
        world
            .clock
            .run(d.move_checked("a.md", None, &hash, revision))?
    );
    let later = Revision {
        revision: 3,
        ..revision
    };
    assert!(!world.clock.run(d.restore_capture("a.md", &hash, later))?);
    assert!(!world.clock.run(d.restore_capture(
        "a.md",
        &sync_simulation_host::digest(b"wrong"),
        revision
    ))?);
    d.vault.put("a.md", b"new".to_vec());
    assert!(
        !world
            .clock
            .run(d.restore_capture("a.md", &hash, revision))?
    );
    assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"new");
    world.clock.run(d.vault.remove("a.md"))?;
    assert!(
        world
            .clock
            .run(d.restore_capture("a.md", &hash, revision))?
    );
    assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"old");
    Ok(())
}

#[test]
fn moves_check_the_admitted_size_on_capture_and_recovery() -> Result<()> {
    let world = World::pair()?;
    let d = &world.devices[0];
    let small = admitted(d, 3)?;
    let large = admitted(d, 4)?;
    let hash = sync_simulation_host::digest(b"four");
    let revision = move_revision(d, false);
    d.vault.put("a.md", b"four".to_vec());
    assert!(
        !world
            .clock
            .run(small.move_checked("a.md", None, &hash, revision))?
    );
    assert_eq!(d.stats().borrow().read_calls, 0);
    assert!(
        world
            .clock
            .run(large.move_checked("a.md", None, &hash, revision))?
    );
    assert!(
        !world
            .clock
            .run(small.restore_capture("a.md", &hash, revision))?
    );
    assert_eq!(d.stats().borrow().read_calls, 1);
    assert!(
        world
            .clock
            .run(large.restore_capture("a.md", &hash, revision))?
    );
    assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"four");
    Ok(())
}

#[test]
fn block_readers_enforce_their_own_limits_before_reading_file_bytes() -> Result<()> {
    let world = World::pair()?;
    let device = &world.devices[0];
    device.vault.put("a.md", b"longer".to_vec());
    world.clock.run(async {
        let grant = device.budget.request_bounded(64).await?;
        let mut small = device.for_grant(&grant);
        let mut large = small.clone();
        small.limit_verification(5);
        large.limit_verification(6);
        assert!(!small.fits_verification("a.md").await?);
        assert!(large.fits_verification("a.md").await?);
        let error = small.upload_digest("a.md", 5).await.unwrap_err();
        assert!(small.deferred_snapshot(&error));
        assert!(small.deferred_snapshot(&small.source("a.md").await.unwrap_err()));
        assert_eq!(device.stats().borrow().read_calls, 0);
        assert_eq!(large.source("a.md").await?, b"longer");

        // Verification may see a smaller file. A planned upload must
        // still have exactly the queued number of bytes.
        device.vault.put("a.md", b"new".to_vec());
        let error = small.snapshot("a.md", 5, grant.hold(5)?).await.unwrap_err();
        assert!(small.deferred_snapshot(&error));
        assert_eq!(device.stats().borrow().read_calls, 1);
        assert_eq!(
            small.upload_digest("a.md", 5).await?,
            (sync_simulation_host::digest(b"new"), 3)
        );
        Ok(())
    })
}

#[test]
fn a_snapshot_rejects_a_same_length_replacement_during_the_read() -> Result<()> {
    let world = World::pair()?;
    let device = &world.devices[0];
    device.vault.put("a.md", b"first".to_vec());
    world.clock.run(async {
        let grant = device.budget.request_bounded(5).await?;
        let mut read = std::pin::pin!(device.snapshot("a.md", 5, grant.hold(5)?));
        assert!(futures_util::poll!(&mut read).is_pending());
        device.vault.put("a.md", b"other".to_vec());
        let error = read.await.unwrap_err();
        assert!(!device.deferred_snapshot(&error));
        Ok(())
    })
}

#[test]
fn a_swap_recovers_when_the_adapter_captured_both_files() -> Result<()> {
    let mut world = World::pair()?;
    let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
    for (from, to) in [("a.md", "temp.md"), ("b.md", "a.md"), ("temp.md", "b.md")] {
        world.rename(0, from, to)?;
        world.push(0)?;
    }
    world.devices[1].vault.capture_next_move.set(true);
    world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 1)?;
    assert!(world.files(1).is_empty());
    world.sync_once(1)?;
    let ids = world.expect_files(&[("a.md", b"right"), ("b.md", b"left")])?;
    assert_eq!(ids["a.md"], original["b.md"]);
    assert_eq!(ids["b.md"], original["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_unpublished_conflict_capture_survives_the_next_rotation() -> Result<()> {
    for prefer_remote in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"left"), ("b.md", b"right")])?;
        let swap = |world: &World| -> Result<()> {
            for (from, to) in [("a.md", "temp.md"), ("b.md", "a.md"), ("temp.md", "b.md")] {
                world.rename(0, from, to)?;
                world.push(0)?;
            }
            Ok(())
        };
        world.set_prefer_remote(1, prefer_remote)?;
        world.write(1, "a.md", b"offline")?;
        swap(&world)?;
        world.write(0, "b.md", b"edited")?;
        world.push(0)?;
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 2)?;
        world.devices[1].vault.capture_next_move.set(!prefer_remote);
        world.interrupt_on(1, Request::Pull, Fault::AfterWrite, 0)?;
        assert_eq!(world.files(1).len(), 1);
        swap(&world)?;
        world.sync_in_order(1, 0)?;
        let files = world.files(1);
        assert_eq!(files["a.md"], b"edited");
        assert_eq!(files["b.md"], b"right");
        assert_eq!(files.len(), if prefer_remote { 2 } else { 3 });
        assert_eq!(
            files.values().filter(|bytes| **bytes == b"offline").count(),
            usize::from(!prefer_remote)
        );
        let ids = world.expect_stable()?;
        for path in ["a.md", "b.md"] {
            assert_eq!(ids[path], original[path]);
        }
    }
    Ok(())
}
