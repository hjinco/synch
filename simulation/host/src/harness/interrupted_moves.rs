//! Moving an upload source again while its receipt is still outstanding.
use super::*;
use sync_vault_store::UploadPhase::{self, Committing, Sending};

pub(super) fn stop_upload_at(world: &World, phase: UploadPhase) -> Result<()> {
    let device = &world.devices[0];
    world.clock.run(async {
        let mut push = std::pin::pin!(device.drain(true));
        poll_fn(|cx| {
            let progress = push.as_mut().poll(cx);
            let current = device
                .store
                .local_state("b.md")
                .and_then(|s| s.dirty)
                .and_then(|p| p.upload_phase());
            if current == Some(phase) && progress.is_pending() {
                return Poll::Ready(Ok(()));
            }
            progress.map(|result| result.and(Err(format!("missed upload phase {phase:?}"))))
        })
        .await
    })
}

fn interrupted(phase: UploadPhase, copy: bool) -> Result<(World, String)> {
    let world = World::new(2, |ids| ids[0])?;
    world.write(0, "a.md", b"before".to_vec())?;
    if copy {
        world.write(0, "copy.md", b"edited".to_vec())?;
    }
    world.push(0)?;
    world.pull_all()?;
    let original = world.verify_store(0)?["a.md"].clone();
    world.rename(0, "a.md", "b.md")?;
    world.write(0, "b.md", b"edited".to_vec())?;
    stop_upload_at(&world, phase)?;
    Ok((world, original))
}

fn move_pending(world: &World, target: &str) {
    assert_eq!(
        world.rename(0, "b.md", target).err().as_deref(),
        Some("Unresolved v3 revision")
    );
}

fn settle(world: &World) -> Result<()> {
    world.scan(0)?;
    if let Err(error) = world.push(0) {
        assert_eq!(error, "Upload source changed");
    }
    world.scan(0)?;
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    Ok(())
}

#[test]
fn moving_again_during_an_upload_keeps_history_when_the_original_name_is_reused() -> Result<()> {
    for (phase, reuse_first, restart, replacement) in [
        (Sending, false, false, b"new".as_slice()),
        (Committing, true, false, b"new"),
        (Sending, false, true, b"new"),
        (Committing, true, true, b"new"),
        (Sending, true, false, b"edited"),
        (Committing, false, false, b"edited"),
    ] {
        let (mut world, original) = interrupted(phase, false)?;
        if reuse_first {
            world.write(0, "a.md", replacement.to_vec())?;
        }
        move_pending(&world, "c.md");
        if !reuse_first {
            world.write(0, "a.md", replacement.to_vec())?;
        }
        if restart {
            world.reopen(0)?;
        }
        settle(&world)?;
        let fresh = world.join()?;
        world.pull(fresh)?;
        for peer in [0, 1, fresh] {
            let ids = world.verify_store(peer)?;
            assert_eq!(ids["c.md"], original, "{phase:?} restart={restart}");
            assert_ne!(ids["a.md"], original);
            let files = world.files(peer);
            assert_eq!(files["c.md"], b"edited");
            assert_eq!(files["a.md"], replacement);
        }
    }
    Ok(())
}

#[test]
fn a_copy_cannot_override_a_witnessed_rename_or_undo() -> Result<()> {
    for phase in [Sending, Committing] {
        for target in ["a.md", "c.md"] {
            let (world, original) = interrupted(phase, false)?;
            let d = &world.devices[0];
            d.vault.put("copy.md", b"edited".to_vec());
            move_pending(&world, target);
            d.vault.put("a.md", b"later".to_vec());
            settle(&world)?;
            let ids = world.verify_store(0)?;
            assert_eq!(ids[target], original, "{phase:?} target={target}");
            assert_ne!(ids["copy.md"], original);
            assert_eq!(world.files(1)["a.md"], b"later");
            assert_eq!(world.files(1)["copy.md"], b"edited");
        }
    }
    Ok(())
}

#[test]
fn a_missing_identical_file_cannot_claim_a_witnessed_move() -> Result<()> {
    for phase in [Sending, Committing] {
        let (world, original) = interrupted(phase, true)?;
        let d = &world.devices[0];
        world.clock.run(d.vault.remove("copy.md"))?;
        move_pending(&world, "c.md");
        d.vault.put("a.md", b"later".to_vec());
        settle(&world)?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids["c.md"], original);
        assert!(!ids.contains_key("copy.md"));
        assert_ne!(ids["a.md"], original);
    }
    Ok(())
}

#[test]
fn a_second_rename_before_the_receipt_can_also_be_missed() -> Result<()> {
    for notified in [false, true] {
        let (world, original) = interrupted(Sending, false)?;
        move_pending(&world, "c.md");
        if notified {
            world.rename(0, "c.md", "d.md")?;
        } else {
            world
                .clock
                .run(world.devices[0].vault.rename("c.md", "d.md"))?;
        }
        world.devices[0].vault.put("a.md", b"later".to_vec());
        settle(&world)?;
        assert_eq!(world.verify_store(0)?["d.md"], original);
    }
    Ok(())
}
