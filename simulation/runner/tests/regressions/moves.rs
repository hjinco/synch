use sync_simulation_host::{
    Result,
    harness::{Fault, World},
};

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
