use sync_simulation_harness::{Fault, World};
use sync_simulation_host::Result;

#[test]
fn edited_move_keeps_history_at_a_deleted_name_after_restart() -> Result<()> {
    for lost_receipt in [false, true] {
        // Identical bytes must not revive the deleted file's history.
        for text in ["edited", "removed"] {
            let mut world = World::pair()?;
            let original = world.seed(&[("old.md", b"removed"), ("keep.md", b"original")])?;
            world.delete(0, "old.md")?;
            if lost_receipt {
                world.interrupt(0, Fault::AfterCommit)?;
            }
            // The edit reaches disk before the watcher observes the move.
            world.write_unnoticed(0, "keep.md", text.as_bytes());
            world.rename(0, "keep.md", "old.md")?;
            world.reopen(0)?;
            world.sync_in_order(0, 1)?;

            let ids = world.expect_files(&[("old.md", text.as_bytes())])?;
            assert_eq!(
                ids["old.md"], original["keep.md"],
                "lost receipt={lost_receipt}, saved {text:?}"
            );
            assert_eq!(world.expect_stable()?, ids);
        }
    }
    Ok(())
}

#[test]
fn an_interrupted_pull_combines_an_offline_edit_and_a_move_after_restart() -> Result<()> {
    let moved = "archive/note.md";
    for edit_first in [false, true] {
        let mut world = World::pair()?;
        let original = world.seed(&[("note.md", b"before")])?;
        world.rename(0, "note.md", moved)?;
        world.write(1, "note.md", b"offline edit")?;
        let (first, second) = if edit_first { (1, 0) } else { (0, 1) };
        world.push(first)?;

        // The new contents reached the destination before the crash.
        // Check the reopened disk before recovery can repair either path.
        world.cancel_after_install(second, moved)?;
        world.reopen(second)?;
        let files = world.files(second);
        assert_eq!(files.len(), 1, "edit first={edit_first}");
        assert_eq!(files[moved], b"offline edit", "edit first={edit_first}");

        world.sync_in_order(second, first)?;
        let ids = world.expect_files(&[(moved, b"offline edit")])?;
        assert_eq!(ids[moved], original["note.md"], "edit first={edit_first}");
        world.expect_stable()?;
    }
    Ok(())
}
