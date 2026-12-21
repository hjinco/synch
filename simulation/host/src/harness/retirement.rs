//! Retire an interrupted create without leaking a server reservation.
use super::*;
use crate::{clock::Lane, device::vault_id};
use sync_runtime::{
    application::blocks::Host,
    transport::v3::{Request, Upload},
};
use sync_vault_store::upload_cancellations;

fn setup(length: usize) -> Result<(World, String)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"published".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let original = world.verify_store(0)?["a.md"].clone();
    world.write(0, "b.md", vec![1; length])?;
    Ok((world, original))
}

fn sending(device: &Device) -> Option<Upload> {
    let state = device.store.local_state("b.md").filter(|s| s.sending())?;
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
        // Let PUT reach the real engine. Drop the future during the
        // reply, while the client still has a Sending attempt.
        let upload = world.clock.run(async {
            let mut push = std::pin::pin!(device.drain(true));
            poll_fn(|cx| {
                let progress = push.as_mut().poll(cx);
                if let Some(upload) = sending(device)
                    && remote(&world, &upload.status(None, None)?).is_ok()
                {
                    return Poll::Ready(Ok(upload));
                }
                progress.map(|result| result.and(Err("missed staged transfer".to_string())))
            })
            .await
        })?;
        world.clock.run(device.vault.remove("b.md"))?;
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"latest".to_vec())?;
        let pending = |world: &World| {
            world
                .clock
                .run(upload_cancellations(&world.devices[0].store, vault_id()))
        };
        assert_eq!(pending(&world)?, [upload.transfer].into());
        device.clock.1.armed.set(Some((Fault::NetworkError, 0)));
        assert_eq!(world.push(0).err().as_deref(), Some(INJECTED));
        assert_eq!(pending(&world)?, [upload.transfer].into());
        let status = upload.status(None, None)?;
        assert!(remote(&world, &status).is_ok());
        if other_device {
            // The same vault database can be reopened by another editor.
            // The engine forbids cancelling a different device's transfer.
            let other = &world.devices[1];
            other.store.copy_from(&device.store);
            other.vault.copy_from(&device.vault);
            world.write(1, "other.md", b"independent".to_vec())?;
            world.push(1)?;
            assert_eq!(
                world
                    .clock
                    .run(upload_cancellations(&other.store, vault_id()))?,
                [upload.transfer].into()
            );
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
        assert_eq!(pending(&world)?, [upload.transfer].into());
        world.push(0)?;
        assert!(pending(&world)?.is_empty());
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
            let before = device.stats().borrow().http_requests;
            let transfer = poll_fn(|cx| {
                let progress = push.as_mut().poll(cx);
                if device.stats().borrow().http_requests > before
                    && let Some(upload) = sending(device)
                {
                    return Poll::Ready(Ok(upload));
                }
                progress.map(|result| result.and(Err("missed first PUT".to_string())))
            })
            .await?;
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
            // Hold the first request outside the server long enough for
            // the second session to attempt DELETE on an absent upload.
            let world = &world;
            let delayed = async move {
                for _ in 0..12 {
                    world.clock.wait(Lane::Timer, 1.).await;
                }
                if recover_first {
                    // Drop during the response, leaving the resumed client as
                    // the only one responsible for cancelling this upload.
                    return poll_fn(|cx| {
                        let poll = push.as_mut().poll(cx);
                        if remote(world, &transfer.status(None, None)?).is_ok() {
                            return Poll::Ready(Ok(()));
                        }
                        poll.map(|result| result.and(Err("missed delayed PUT".into())))
                    })
                    .await;
                }
                push.await
            };
            let next = second.drain(true);
            let (old, new) = futures_util::future::join(delayed, next).await;
            if recover_first {
                old?;
                assert_eq!(new.err().as_deref(), Some("Upload source changed"));
            } else {
                assert!(old.is_err());
                new?;
            }
            Ok::<_, String>(transfer)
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
