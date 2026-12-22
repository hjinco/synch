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
