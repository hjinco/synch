use super::*;
use Boundary::{Commit, Upload};

#[test]
fn a_cancelled_upload_matches_only_the_interrupted_move_once() -> Result<()> {
    for at in [Upload, Commit] {
        let world = World::pair()?;
        world.write(0, "b.md", b"original")?;
        world.cancel_at(0, Request::Push, at)?;
        let d = &world.devices[0];
        let (id, mutation) = d.store.unconfirmed_upload("b.md").unwrap();
        let mut moved = BTreeMap::from([(id.clone(), mutation)]);
        assert!(!d.store.take_reopened(&mut moved));
        assert_eq!(moved.len(), 1);
        world.clock.run(d.vault.rename("b.md", "c.md"))?;
        world.try_push_edits(0)?;
        let mut unrelated = BTreeMap::from([(id, "unrelated".into())]);
        assert!(!d.store.take_reopened(&mut unrelated));
        assert!(unrelated.is_empty());
        assert!(d.store.take_reopened(&mut moved));
        assert!(!d.store.take_reopened(&mut moved));
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["c.md"], b"original");
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}

#[test]
fn an_accepted_upload_cannot_authorize_a_retry_after_a_move() -> Result<()> {
    let mut world = World::pair()?;
    world.write(0, "b.md", b"original")?;
    world.interrupt(0, Fault::AfterCommit)?;
    let d = &world.devices[0];
    let (id, mutation) = d.store.unconfirmed_upload("b.md").unwrap();
    let mut moved = BTreeMap::from([(id, mutation)]);
    world.clock.run(d.vault.rename("b.md", "c.md"))?;
    world.pull(0)?;
    assert!(!d.store.take_reopened(&mut moved));
    assert!(moved.is_empty());
    world.push(0)?;
    world.pull_all()?;
    assert_eq!(world.files(1)["c.md"], b"original");
    assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    Ok(())
}

#[test]
fn a_move_never_retires_an_unresolved_upload() -> Result<()> {
    use sync_vault_store::{
        Op, PushWrite,
        UploadPhase::{Committing, Planning, Sending},
    };
    for (at, phase) in [
        (Upload, Sending),
        (Commit, Committing),
        (Boundary::Reading, Planning),
    ] {
        let world = World::pair()?;
        world.seed(&[("a.md", b"published")])?;
        world.write(0, "b.md", b"old")?;
        world.cancel_at(0, Request::Push, at)?;
        let d = &world.devices[0];
        if phase != Committing {
            // A journal for another vault is never evidence of an unsent edit here.
            let state = d.store.local_state("b.md").unwrap();
            let foreign = "00000000-0000-4000-8000-000000000099".parse().unwrap();
            let (write, _) = PushWrite::upload(Some(state.clone()), state.into(), phase, foreign);
            assert!(
                world
                    .clock
                    .run(sync_vault_store::run(&d.store, Op::CommitPush(vec![write])))?
            );
        }
        let before = d.store.local_state("b.md").unwrap();
        assert_eq!(
            d.store.unconfirmed_upload("b.md").is_some(),
            phase == Committing
        );
        world.clock.run(d.vault.remove("b.md"))?;
        world.rename(0, "a.md", "b.md")?;
        assert_eq!(d.store.local_state("b.md"), Some(before));
        assert!(d.store.local_state("a.md").is_some());
    }
    Ok(())
}

#[test]
fn a_late_rename_over_an_abandoned_create_also_publishes_the_new_source() -> Result<()> {
    let world = World::pair()?;
    let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
    world.write(0, "b.md", b"abandoned")?;
    let d = &world.devices[0];
    world.clock.run(d.vault.remove("b.md"))?;
    world.clock.run(d.vault.rename("a.md", "b.md"))?;
    d.vault.put("a.md", b"replacement".to_vec());
    world.clock.run(d.observe(
        "b.md",
        Change::Rename {
            old_path: "a.md".into(),
            from_included: true,
            has_file: true,
        },
    ))?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.verify_store(0)?;
    assert_eq!(ids, world.verify_store(1)?);
    assert_eq!(ids["b.md"], original);
    assert_ne!(ids["a.md"], original);
    assert_eq!(world.files(1)["a.md"], b"replacement");
    assert_eq!(world.files(1)["b.md"], b"published");
    Ok(())
}

#[test]
fn moving_a_published_file_over_an_abandoned_create_preserves_history() -> Result<()> {
    for (at, draft, edited) in [
        (None, b"old".as_slice(), false),
        (None, b"published", false),
        (Some(Boundary::Reading), b"old", false),
        (Some(Boundary::Reading), b"old", true),
        (Some(Upload), b"old", false),
        (Some(Upload), b"old", true),
    ] {
        let mut world = World::pair()?;
        let original = world.seed(&[("a.md", b"published")])?["a.md"].clone();
        // The other name disappeared before its create could be
        // sent. Its watcher was lost, so the local draft remains.
        world.write(0, "b.md", draft)?;
        if let Some(at) = at {
            world.cancel_at(0, Request::Push, at)?;
        }
        let expected = if edited {
            world.write(0, "a.md", b"updated")?;
            b"updated".as_slice()
        } else {
            b"published".as_slice()
        };
        world.clock.run(world.devices[0].vault.remove("b.md"))?;
        world.rename(0, "a.md", "b.md")?;
        world.reopen(0)?;
        world.push(0)?;
        world.pull_all()?;
        let fresh = world.join()?;
        world.pull(fresh)?;
        for peer in [0, 1, fresh] {
            let ids = world.verify_store(peer)?;
            assert_eq!(ids.len(), 1);
            assert_eq!(ids["b.md"], original, "at={at:?} edited={edited}");
            assert_eq!(world.files(peer)["b.md"], expected);
        }
        let synced = world.cursor();
        world.scan(0)?;
        world.push(0)?;
        assert_eq!(world.cursor(), synced);
    }
    Ok(())
}

#[test]
fn renaming_over_an_unconfirmed_entry_defers_to_the_original_receipt() -> Result<()> {
    for deleted in [false, true] {
        let mut world = World::pair()?;
        world.write(0, "note.md", b"first")?;
        if deleted {
            world.push(0)?;
            world.delete(0, "note.md")?;
        }
        world.interrupt(0, Fault::AfterCommit)?;
        if !deleted {
            world.rename_with_pending_upload(0, "note.md", "temp.md")?;
        }
        world.write(0, "temp.md", b"edited")?;
        let before = world.cursor();
        world.rename(0, "temp.md", "note.md")?;
        assert_eq!(world.cursor(), before);
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.cursor(), before + 1);
        for peer in 0..2 {
            assert_eq!(world.files(peer).len(), 1);
            assert_eq!(world.files(peer)["note.md"], b"edited");
        }
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
    }
    Ok(())
}
