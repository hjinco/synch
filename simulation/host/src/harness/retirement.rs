//! Retire an interrupted create without leaking a server reservation.
use super::*;

use sync_runtime::{
    application::blocks::Host,
    transport::v3::{Request, Upload},
};

fn setup(length: usize) -> Result<(World, String)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"published".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let original = world.verify_store(0)?["a.md"].clone();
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

fn remote(world: &World, request: &Request) -> Result<()> {
    world
        .remote
        .borrow()
        .engine
        .as_ref()
        .unwrap()
        .http(world.devices[0].peer, request, None)
        .map(drop)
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
        world.stop_upload(Boundary::Uploaded)?;
        let upload = current_upload(device).ok_or("missing transfer")?;
        let status = upload.status(None, None)?;
        remote(&world, &status)?;
        world.clock.run(device.vault.remove("b.md"))?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"latest".to_vec())?;
        device.clock.1.armed.set(Some((Fault::NetworkError, 0)));
        assert_eq!(world.push(0), Err(Error::Injected(Fault::NetworkError)));
        assert!(remote(&world, &status).is_ok());
        if other_device {
            // The same vault database can be reopened by another editor.
            // The engine forbids cancelling a different device's transfer.
            let other = &world.devices[1];
            other.store.copy_from(&device.store);
            other.vault.copy_from(&device.vault);
            world.write(1, "other.md", b"independent".to_vec())?;
            world.push(1)?;
            assert!(remote(&world, &status).is_ok());
            assert!(world.verify_store(1)?.contains_key("other.md"));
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
        assert_eq!(world.files(1)["b.md"], b"latest");
        assert_eq!(world.verify_store(1)?["b.md"], original);
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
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
            let mut push = Box::pin(device.drain(true));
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
            let second = device.restart(&world.key)?;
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
            let (new, old) = futures_util::future::join(second.drain(true), delayed).await;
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
        assert_eq!(world.verify_store(1)?["b.md"], original);
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}
