//! Retire an interrupted create without leaking a server reservation.
use super::*;

use sync_protocol::transport::v3::{Request as WireRequest, Upload};
use sync_runtime::transfer::v3::Network;

fn setup(length: usize) -> Result<(World, String)> {
    let world = World::pair()?;
    let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
    world.write(0, "b.md", vec![1; length])?;
    Ok((world, original))
}

fn current_upload(device: &Device) -> Option<Upload> {
    let state = device.store.local_state("b.md")?;
    let edit = state.dirty.as_ref()?;
    let root = edit.v3.as_ref()?.content_ref?;
    Some(Upload {
        transfer: state.upload_id().ok()?,
        root: *root.root_id(),
    })
}

fn remote(world: &World, request: &WireRequest) -> Result<()> {
    world.devices[0].probe_transfer(request)
}

fn assert_released(world: &World, upload: Upload) {
    let result = remote(world, &upload.status(None, None).unwrap());
    assert!(
        matches!(result, Err(e) if Device::transfer_missing(&e) || Device::transfer_closed(&e)),
        "orphaned reservation for {}",
        upload.transfer
    );
}

#[test]
fn a_retired_transfer_releases_its_reservation_after_a_restart() -> Result<()> {
    for (lost_ack, other_device) in [(false, false), (true, false), (false, true)] {
        let (mut world, original) = setup(3)?;
        let device = &world.devices[0];
        // Interrupt the reply after the server received the bytes.
        world.cancel_at(0, Request::Push, Boundary::Uploaded)?;
        let upload = current_upload(device).ok_or("missing transfer")?;
        let status = upload.status(None, None)?;
        remote(&world, &status)?;
        world.clock.run(device.vault.remove("b.md"))?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"latest")?;
        world.interrupt_on(0, Request::Push, Fault::NetworkError, 0)?;
        let device = &world.devices[0];
        assert!(remote(&world, &status).is_ok());
        let mut expected = vec![("b.md", b"latest".as_slice())];
        if other_device {
            // The same vault database can be reopened by another editor.
            // The engine forbids cancelling a different device's transfer.
            let other = &world.devices[1];
            other.store.copy_from(&device.store);
            other.vault.copy_from(&device.vault);
            world.write(1, "other.md", b"independent")?;
            world.push(1)?;
            assert!(remote(&world, &status).is_ok());
            assert!(world.verify_store(1)?.contains_key("other.md"));
            expected.push(("other.md", b"independent"));
            device.store.copy_from(&other.store);
            device.vault.copy_from(&other.vault);
        }
        if lost_ack {
            // DELETE succeeded but its acknowledgement never reached the client.
            remote(&world, &upload.cancel())?;
        }
        world.reopen(0)?;
        world.push(0)?;
        assert_released(&world, upload);
        world.pull_all()?;
        let ids = world.expect_files(&expected)?;
        assert_eq!(ids["b.md"], original);
    }
    Ok(())
}

#[test]
fn retirement_cannot_overtake_a_delayed_first_put() -> Result<()> {
    for (length, recover_first) in [
        (3, false),
        (sync_content::v3::MAX_BLOCK + 1, false),
        (3, true),
        (sync_content::v3::MAX_BLOCK + 1, true),
    ] {
        let (world, original) = setup(length)?;
        let device = &world.devices[0];
        let upload = world.clock.run(async {
            let mut push = Box::pin(device.transfer(Request::Push));
            device.until(Boundary::Upload, push.as_mut()).await?;
            let transfer = current_upload(device).ok_or("missing transfer")?;
            device.vault.remove("b.md").await?;
            if !recover_first {
                device.vault.rename("a.md", "b.md").await?;
                device
                    .observe(
                        "b.md",
                        Change::Rename {
                            old_path: "a.md".into(),
                            from_included: true,
                            has_file: true,
                        },
                    )
                    .await?;
            }
            // Reopening the same database can replace its store wrapper
            // and coordinator while a host HTTP request is still running.
            let second = world.simulation.restart(device)?;
            // Start recovery while the first request is still in flight.
            // The sessions may serialize cancellation behind the PUT.
            let delayed = async move {
                if recover_first {
                    device.until(Boundary::Uploaded, push.as_mut()).await?;
                    // Drop the reply before the original session can finish.
                    Ok(())
                } else {
                    push.await
                }
            };
            let (new, old) =
                futures_util::future::join(second.transfer(Request::Push), delayed).await;
            if recover_first {
                old?;
                World::push_completed(new)?;
            } else {
                new?;
                assert!(old.is_err());
            }
            Ok::<_, Error>(transfer)
        })?;
        if recover_first {
            world.rename(0, "a.md", "b.md")?;
            world.push(0)?;
        }
        assert_released(&world, upload);
        world.pull_all()?;
        world.expect_histories(&[("b.md", b"published", &original)])?;
    }
    Ok(())
}

#[test]
fn freeing_a_restore_path_releases_the_interrupted_upload_reservation() -> Result<()> {
    let (mut world, [id]) = World::from_legacy([LegacyFile::Deleted("b.md", b"old")])?;
    world.pull(1)?;
    assert_eq!(world.restore_deleted(1, &[(&id, 2)])?, (1, 0));
    world.write(0, "b.md", b"private")?;
    world.cancel_at(0, Request::Push, Boundary::Uploaded)?;
    let upload = current_upload(&world.devices[0]).ok_or("missing upload")?;
    remote(&world, &upload.status(None, None)?)?;
    world.reopen(0)?;
    world.pull(0)?;
    assert_released(&world, upload);
    assert_eq!(world.files(0)["b.md"], b"old");
    assert!(world.files(0).values().any(|b| b == b"private"));
    world.pull(1)?;
    world.expect_stable()?;
    Ok(())
}
