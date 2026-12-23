//! Moving into a deleted name while the other device edits or reuses it.
use super::conflict_path;
use std::collections::BTreeMap;
use sync_simulation_harness::{Fault, Request, World};
use sync_simulation_host::Result;

#[test]
fn a_move_onto_a_pending_deletion_preserves_the_moved_history() -> Result<()> {
    for (lost_receipt, edited, pull_first) in [
        (false, false, false),
        (false, true, false),
        (false, true, true),
        (true, false, false),
        (true, true, true),
    ] {
        let mut world = World::pair()?;
        let before = world.seed(&[("a.md", b"deleted"), ("b.md", b"moved")])?;
        world.delete(0, "a.md")?;
        if lost_receipt {
            world.interrupt(0, Fault::AfterCommit)?;
        }
        world.rename(0, "b.md", "a.md")?;
        let expected = if edited {
            world.write(0, "a.md", b"latest")?;
            b"latest".as_slice()
        } else {
            b"moved".as_slice()
        };
        world.reopen(0)?;
        if pull_first {
            world.pull(0)?;
        }
        world.push(0)?;
        world.pull_all()?;
        let ids = world.expect_files(&[("a.md", expected)])?;
        assert_eq!(
            ids["a.md"], before["b.md"],
            "lost receipt={lost_receipt} edited={edited} pull first={pull_first}"
        );
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_concurrent_change_to_a_deleted_name_preserves_the_other_move() -> Result<()> {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum Concurrent {
        Interrupted,
        Rejected,
        RejectedDelete,
        Delete,
        Edit,
        EditSource,
        Move,
        Reused,
        ReusedInterrupted,
    }
    use Concurrent::*;
    for remote in [
        Interrupted,
        Rejected,
        Delete,
        Edit,
        EditSource,
        Move,
        Reused,
        RejectedDelete,
        ReusedInterrupted,
    ] {
        let mut world = World::pair()?;
        let before = world.seed(&[("a.md", b"deleted"), ("b.md", b"moved")])?;
        world.delete(0, "a.md")?;
        if matches!(remote, Rejected | RejectedDelete) {
            world.interrupt_on(0, Request::Push, Fault::NetworkError, 0)?;
            world.write(1, "a.md", b"first edit")?;
            world.push(1)?;
        }
        world.rename(0, "b.md", "a.md")?;
        if remote != EditSource {
            world.write(0, "a.md", b"latest")?;
        }
        if matches!(remote, Reused | ReusedInterrupted) {
            world.write(0, "b.md", b"third")?;
        }
        match remote {
            Delete | RejectedDelete => world.delete(1, "a.md")?,
            Edit | Rejected | Interrupted | Reused | ReusedInterrupted => {
                world.write(1, "a.md", b"their change")?
            }
            Move => world.rename(1, "a.md", "c.md")?,
            EditSource => world.write(1, "b.md", b"their change")?,
        }
        world.push(1)?;
        world.reopen(0)?;
        if matches!(remote, Interrupted | ReusedInterrupted) {
            world.interrupt(0, Fault::AfterWrite)?;
        }
        for _ in 0..3 {
            world.pull_all()?;
            world.push_all()?;
        }
        world.pull_all()?;
        let expect = |files: &[(&str, &[u8])]| {
            world
                .expect_files(files)
                .map_err(|e| format!("{remote:?}: {e}"))
        };
        match remote {
            Delete | RejectedDelete | EditSource => {
                let content = if remote == EditSource {
                    b"their change".as_slice()
                } else {
                    b"latest"
                };
                assert_eq!(
                    expect(&[("a.md", content)])?["a.md"],
                    before["b.md"],
                    "{remote:?}"
                );
            }
            Move => {
                let ids = expect(&[("a.md", b"latest"), ("c.md", b"deleted")])?;
                assert_eq!(ids["a.md"], before["b.md"]);
                assert_eq!(ids["c.md"], before["a.md"]);
            }
            Edit | Rejected | Interrupted => {
                let ids = expect(&[("a.md", b"their change"), ("b.md", b"latest")])?;
                assert_eq!(ids, before, "{remote:?}");
            }
            Reused | ReusedInterrupted => {
                let conflict = conflict_path(&world)?;
                let ids = expect(&[
                    ("a.md", b"their change"),
                    ("b.md", b"third"),
                    (&conflict, b"latest"),
                ])?;
                assert_eq!(ids["a.md"], before["a.md"], "{remote:?}");
                assert_eq!(ids[&conflict], before["b.md"], "{remote:?}");
                assert_ne!(ids["b.md"], before["b.md"], "{remote:?}");
            }
        }
        world.expect_stable()?;
    }
    Ok(())
}

fn replacing() -> Result<(World, BTreeMap<String, String>)> {
    let world = World::pair()?;
    let before = world.seed(&[("a.md", b"deleted"), ("b.md", b"moved")])?;
    world.delete(0, "a.md")?;
    world.rename(0, "b.md", "a.md")?;
    world.write(0, "a.md", b"latest")?;
    Ok((world, before))
}

#[test]
fn opposite_deletes_and_moves_keep_the_edited_copy() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.delete(1, "b.md")?;
    world.push(1)?;
    world.rename(1, "a.md", "b.md")?;
    world.push(1)?;
    world.converge()?;
    let conflict = conflict_path(&world)?;
    let ids = world.expect_files(&[("b.md", b"deleted"), (&conflict, b"latest")])?;
    assert_eq!(ids["b.md"], before["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_restarted_displacement_keeps_its_destination_after_another_save() -> Result<()> {
    for tracked in [true, false] {
        let (mut world, before) = replacing()?;
        world.scan(0)?;
        if tracked {
            world.write(0, "b.md", b"third")?;
        } else {
            world.write_unnoticed(0, "b.md", b"third");
        }
        world.write(1, "a.md", b"remote")?;
        world.push(1)?;
        world.interrupt(0, Fault::AfterWrite)?;
        let name = conflict_path(&world)?;
        assert_eq!(world.files(0)[&name], b"latest");
        // Edit without a watcher before the startup scan.
        world.write_unnoticed(0, &name, b"later");
        world.write(1, "a.md", b"remote again")?;
        world.push(1)?;
        world.converge()?;
        let ids = world.expect_files(&[
            ("a.md", b"remote again"),
            ("b.md", b"third"),
            (&name, b"later"),
        ])?;
        assert_eq!(ids[&name], before["b.md"]);
        assert_eq!(ids["a.md"], before["a.md"]);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn a_deletion_after_publication_is_not_treated_as_a_capture() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote")?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.delete_unnoticed(0, "b.md")?;
    world.converge()?;
    let ids = world.expect_files(&[("a.md", b"remote")])?;
    assert_eq!(ids["a.md"], before["a.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn editing_the_published_move_and_recreating_its_source_preserves_both() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote")?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.write_unnoticed(0, "a.md", b"new local");
    world.write_unnoticed(0, "b.md", b"new moved");
    world.converge()?;
    let conflict = conflict_path(&world)?;
    let ids = world.expect_files(&[
        ("a.md", b"remote"),
        ("b.md", b"new moved"),
        (&conflict, b"new local"),
    ])?;
    assert_eq!(ids["a.md"], before["a.md"]);
    assert_eq!(ids["b.md"], before["b.md"]);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn renaming_an_interrupted_destination_again_preserves_its_history() -> Result<()> {
    let (mut world, before) = replacing()?;
    world.write(1, "a.md", b"remote")?;
    world.push(1)?;
    world.interrupt(0, Fault::AfterWrite)?;
    world.rename(0, "b.md", "c.md")?;
    world.scan(0)?;
    world.converge()?;
    let ids = world.expect_files(&[("a.md", b"remote"), ("c.md", b"latest")])?;
    assert_eq!(ids["a.md"], before["a.md"]);
    assert_eq!(ids["c.md"], before["b.md"]);
    world.expect_stable()?;
    Ok(())
}
