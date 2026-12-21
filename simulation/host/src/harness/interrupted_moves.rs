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

#[test]
fn saving_the_moved_note_before_receipt_does_not_publish_a_second_history() -> Result<()> {
    for phase in [Sending, Committing] {
        for undo in [false, true] {
            let (world, original) = interrupted(phase, false)?;
            move_pending(&world, "c.md");
            world.write(0, "c.md", b"newer".to_vec())?;
            world.write(0, "c.md", b"latest".to_vec())?;
            assert!(
                world.devices[0]
                    .store
                    .local_state("c.md")
                    .is_none_or(|row| row.entry_id == original)
            );
            if undo {
                world.rename(0, "c.md", "b.md")?;
            }
            settle(&world)?;
            let target = if undo { "b.md" } else { "c.md" };
            assert_eq!(world.files(1)[target], b"latest");
            assert_eq!(world.verify_store(0)?[target], original);
            assert_eq!(world.files(1).len(), 1);
        }
    }
    Ok(())
}

#[test]
fn a_new_save_after_a_lost_receipt_follows_the_confirmed_move() -> Result<()> {
    for edited in [false, true] {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"before".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?["a.md"].clone();
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited".to_vec())?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        world.scan(0)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"latest".to_vec())?;
        settle(&world)?;
        assert_eq!(world.verify_store(0)?["c.md"], original);
        assert_eq!(world.files(1)["c.md"], b"latest");
        assert_eq!(world.files(1).len(), 1);
        world.rename(0, "c.md", "b.md")?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.verify_store(1)?["b.md"], original);
    }
    Ok(())
}

#[test]
fn deleting_a_deferred_destination_ends_the_observed_move() -> Result<()> {
    for missed_create in [false, true] {
        let (world, original) = interrupted(Sending, false)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"newer".to_vec())?;
        world.delete(0, "c.md")?;
        if missed_create {
            world.devices[0].vault.put("c.md", b"unrelated".to_vec());
            world.write(0, "c.md", b"latest".to_vec())?;
        } else {
            world.write(0, "c.md", b"newer".to_vec())?;
        }
        settle(&world)?;
        assert_ne!(world.verify_store(1)?["c.md"], original);
        assert_eq!(
            world.files(1)["c.md"],
            if missed_create {
                b"latest".as_slice()
            } else {
                b"newer"
            }
        );
    }
    Ok(())
}

#[test]
fn saving_the_destination_then_reusing_the_upload_source_keeps_both_files() -> Result<()> {
    for phase in [Sending, Committing] {
        let (world, original) = interrupted(phase, false)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"latest".to_vec())?;
        world.devices[0].vault.put("b.md", b"independent".to_vec());
        settle(&world)?;
        let ids = world.verify_store(1)?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids["b.md"], original);
        assert_eq!(world.files(1)["c.md"], b"latest");
        assert_eq!(world.files(1)["b.md"], b"independent");
    }
    Ok(())
}

#[test]
fn an_undo_ends_the_move_even_when_the_former_target_is_reused() -> Result<()> {
    for (phase, restart) in [
        (Sending, false),
        (Sending, true),
        (Committing, false),
        (Committing, true),
    ] {
        let (mut world, original) = interrupted(phase, false)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"latest".to_vec())?;
        world.rename(0, "c.md", "b.md")?;
        world.write(0, "c.md", b"latest".to_vec())?;
        if restart {
            world.reopen(0)?;
        }
        settle(&world)?;
        let ids = world.verify_store(1)?;
        assert_eq!(ids["b.md"], original);
        assert_ne!(ids["c.md"], original);
    }
    Ok(())
}

#[test]
fn a_recreated_source_cannot_hide_a_saved_move_after_a_lost_receipt() -> Result<()> {
    for replacement in [b"other".as_slice(), b"latest", b"edited"] {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"before".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?["a.md"].clone();
        world.rename(0, "a.md", "b.md")?;
        world.write(0, "b.md", b"edited".to_vec())?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.scan(0)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"latest".to_vec())?;
        world.devices[0].vault.put("b.md", replacement.to_vec());
        settle(&world)?;
        let ids = world.verify_store(1)?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids["b.md"], original);
        assert_eq!(world.files(1)["b.md"], replacement);
        assert_eq!(world.files(1)["c.md"], b"latest");
    }
    Ok(())
}

#[test]
fn a_move_and_its_recreated_source_cannot_straddle_scan_batches() -> Result<()> {
    let (world, original) = interrupted(Sending, false)?;
    move_pending(&world, "c.md");
    world.write(0, "c.md", b"latest".to_vec())?;
    let d = &world.devices[0];
    d.vault.put("b.md", b"independent".to_vec());
    world.scan(0)?;
    assert_eq!(
        world.push(0).err().as_deref(),
        Some("Upload source changed")
    );
    for i in 0..500 {
        d.vault.put(&format!("bb{i}.md"), b"unrelated".to_vec());
    }
    world.scan(0)?;
    assert_eq!(d.store.local_state("c.md").unwrap().entry_id, original);
    assert_ne!(d.store.local_state("b.md").unwrap().entry_id, original);
    Ok(())
}

#[test]
fn moving_an_identical_replacement_does_not_redirect_the_first_move() -> Result<()> {
    let (world, original) = interrupted(Sending, false)?;
    move_pending(&world, "c.md");
    world.write(0, "c.md", b"latest".to_vec())?;
    world.write(0, "b.md", b"edited".to_vec())?;
    world.rename(0, "b.md", "d.md")?;
    settle(&world)?;
    let ids = world.verify_store(1)?;
    assert_eq!(ids["c.md"], original);
    assert_ne!(ids["d.md"], original);
    assert_eq!(world.files(1)["c.md"], b"latest");
    assert_eq!(world.files(1)["d.md"], b"edited");
    Ok(())
}

#[test]
fn a_new_create_at_the_source_cannot_rewrite_an_edit_reopened_for_rescan() -> Result<()> {
    for rename in [false, true] {
        let (world, original) = interrupted(Sending, false)?;
        move_pending(&world, "c.md");
        world.write(0, "c.md", b"latest".to_vec())?;
        world.scan(0)?;
        assert_eq!(
            world.push(0).err().as_deref(),
            Some("Upload source changed")
        );
        world.write(0, "b.md", b"replacement".to_vec())?;
        let replacement = if rename {
            world.rename(0, "b.md", "d.md")?;
            "d.md"
        } else {
            "b.md"
        };
        settle(&world)?;
        let ids = world.verify_store(1)?;
        assert_eq!(ids["c.md"], original);
        assert_ne!(ids[replacement], original);
        assert_eq!(world.files(1)["c.md"], b"latest");
        assert_eq!(world.files(1)[replacement], b"replacement");
    }
    Ok(())
}

#[test]
fn a_saved_move_still_awaiting_receipt_survives_a_restart() -> Result<()> {
    for phase in [Sending, Committing] {
        for scan in [false, true] {
            let (mut world, original) = interrupted(phase, false)?;
            move_pending(&world, "c.md");
            world.write(0, "c.md", b"latest".to_vec())?;
            if scan {
                world.scan(0)?;
            }
            world.reopen(0)?;
            settle(&world)?;
            assert_eq!(world.verify_store(1)?["c.md"], original);
            assert_eq!(world.files(1)["c.md"], b"latest");
        }
    }
    Ok(())
}

#[test]
fn restart_after_a_delete_cannot_give_the_old_upload_a_new_files_history() -> Result<()> {
    for edited in [false, true] {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"original".to_vec())?;
        world.write(0, "other.md", b"unrelated".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let incoming = world.verify_store(0)?["other.md"].clone();
        world.rename(0, "a.md", "b.md")?;
        if edited {
            world.write(0, "b.md", b"edited".to_vec())?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        move_pending(&world, "c.md");
        world.scan(0)?;
        world.delete(0, "c.md")?;
        // The next rename reached disk, but the watcher was lost on restart.
        world
            .clock
            .run(world.devices[0].vault.rename("other.md", "b.md"))?;
        world.reopen(0)?;
        settle(&world)?;
        assert_eq!(world.verify_store(1)?["b.md"], incoming);
        assert_eq!(world.files(1)["b.md"], b"unrelated");
        assert_eq!(world.files(1).len(), 1);
    }
    Ok(())
}

#[test]
fn a_first_upload_with_a_lost_receipt_keeps_its_id_after_a_save_and_restart() -> Result<()> {
    let mut world = World::new(2, |ids| ids[0])?;
    world.write(0, "b.md", b"original".to_vec())?;
    world.interrupt(0, Fault::AfterCommit)?;
    world.pull(1)?;
    let original = world.verify_store(1)?["b.md"].clone();
    move_pending(&world, "c.md");
    world.write(0, "c.md", b"latest".to_vec())?;
    world.reopen(0)?;
    settle(&world)?;
    assert_eq!(world.verify_store(1)?["c.md"], original);
    assert_eq!(world.files(1)["c.md"], b"latest");
    Ok(())
}
