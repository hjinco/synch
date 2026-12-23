use sync_simulation_harness::{Fault, Request, UploadStage, World};
use sync_simulation_host::Result;

#[test]
fn reconnect_catches_up_on_a_save_missed_while_disconnected() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    let before = world.cursor();
    world.drop_connection(1)?;
    world.write(0, "note.md", b"after")?;
    world.advance_by(150)?;
    assert_eq!(world.cursor(), before + 1);
    assert_eq!(world.files(1)["note.md"], b"before");
    world.run_until_idle()?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn failed_startup_still_listens_after_an_automatic_retry() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.watch(0)?;
    world.interrupt_on(1, Request::StartWatching, Fault::NetworkError, 0)?;
    world.run_until_idle()?;
    world.write_online(0, "note.md", b"after")?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn pulling_during_reconnect_keeps_listening_for_future_edits() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    world.drop_connection(1)?;
    world.pull(1)?;
    world.write_online(0, "note.md", b"after")?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn pushing_during_reconnect_defers_catch_up_until_events_resume() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    world.drop_connection(1)?;
    world.write(0, "note.md", b"after")?;
    world.advance_by(150)?;
    world.push(1)?;
    assert_eq!(world.files(1)["note.md"], b"before");
    world.run_until_idle()?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn stopping_a_disconnected_watcher_cancels_reconnect() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    world.drop_connection(1)?;
    world.stop_watching(1)?;
    world.write_online(0, "note.md", b"after")?;
    world.advance_by(60_000)?;
    assert_eq!(world.files(1)["note.md"], b"before");
    world.watch(1)?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_crash_after_acceptance_does_not_lose_the_other_watchers_notification() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    let before = world.cursor();
    world.write(0, "note.md", b"after")?;
    world.interrupt_on(0, Request::LocalChange, Fault::AfterCommit, 0)?;
    assert_eq!(world.files(1)["note.md"], b"before");
    world.advance_by(0)?;
    assert_eq!(world.files(1)["note.md"], b"after");
    assert_eq!(world.verify_store(1)?, ids);
    world.watch(0)?;
    world.run_until_idle()?;
    assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
    assert_eq!(world.cursor(), before + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_one_shot_sync_stops_automatic_work_until_watching_resumes() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    world.sync_once(0)?;
    world.write(0, "note.md", b"offline")?;
    world.run_until_idle()?;
    assert_eq!(world.files(1)["note.md"], b"before");
    world.watch(0)?;
    assert_eq!(world.expect_files(&[("note.md", b"offline")])?, ids);
    world.write_online(1, "note.md", b"online")?;
    assert_eq!(world.expect_files(&[("note.md", b"online")])?, ids);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn an_interrupted_upload_retries_automatically_with_later_edits() -> Result<()> {
    let mut world = World::pair()?;
    world.start_watching()?;
    world.write(0, "first.md", b"first")?;
    world.interrupt_on(0, Request::LocalChange, Fault::NetworkError, 0)?;
    world.write(0, "second.md", b"second")?;
    world.advance_by(100)?;
    assert!(world.files(1).is_empty());
    world.run_until_idle()?;
    world.expect_files(&[("first.md", b"first"), ("second.md", b"second")])?;
    assert_eq!(world.cursor(), 2);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_reopened_watcher_scans_offline_edits_and_publishes_later_saves() -> Result<()> {
    for writer in [0, 1] {
        let mut world = World::pair()?;
        let ids = world.seed(&[("note.md", b"before")])?;
        let before = world.cursor();
        world.write_unnoticed(writer, "note.md", b"offline");
        world.reopen(writer)?;
        world.start_watching()?;
        assert_eq!(world.expect_files(&[("note.md", b"offline")])?, ids);
        world.write_online(writer, "note.md", b"online")?;
        assert_eq!(world.expect_files(&[("note.md", b"online")])?, ids);
        assert_eq!(world.cursor(), before + 2);
        world.expect_stable()?;
    }
    Ok(())
}

#[test]
fn stopping_before_the_debounce_preserves_the_draft_for_reopen() -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    let before = world.writes();
    world.write(0, "note.md", b"draft")?;
    world.stop_watching(0)?;
    world.run_until_idle()?;
    assert_eq!(world.writes(), before);
    assert_eq!(world.files(1)["note.md"], b"before");
    world.reopen(0)?;
    world.start_watching()?;
    assert_eq!(world.expect_files(&[("note.md", b"draft")])?, ids);
    assert_eq!(world.cursor(), before.0 + 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_new_save_while_waiting_for_retry_keeps_both_edits() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[])?;
    world.start_watching()?;
    world.write(0, "a.md", "first")?;
    assert!(world.retry(0).is_err());
    assert_eq!(world.cursor(), 0);
    world.interrupt_on(0, Request::LocalChange, Fault::NetworkError, 0)?;
    world.write(0, "b.md", "second")?;
    world.retry(0)?;
    world.pull_all()?;
    world.expect_files(&[("a.md", b"first"), ("b.md", b"second")])?;
    assert_eq!(world.cursor(), 2);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn a_failed_second_write_retries_without_losing_the_first_download() -> Result<()> {
    let mut world = World::pair()?;
    world.write(1, "one.md", "first")?;
    world.write(1, "two.md", "second")?;
    world.push(1)?;
    let before = world.writes();
    world.interrupt_on(0, Request::Pull, Fault::WriteError, 1)?;
    assert_eq!(world.files(0).len(), 1);
    world.retry(0)?;
    world.expect_files(&[("one.md", b"first"), ("two.md", b"second")])?;
    assert_eq!(world.writes(), before);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn autosaves_during_upload_only_publish_the_latest_save() -> Result<()> {
    autosaves_during_push(UploadStage::Upload, b"latest save", 1)?;
    autosaves_during_push(UploadStage::Upload, b"final", 1)
}

#[test]
fn autosaves_during_commit_follow_the_accepted_save() -> Result<()> {
    autosaves_during_push(UploadStage::Commit, b"latest save", 2)?;
    autosaves_during_push(UploadStage::Commit, b"final", 2)
}

fn autosaves_during_push(stage: UploadStage, latest: &[u8], commits: u64) -> Result<()> {
    let mut world = World::pair()?;
    let ids = world.seed(&[("note.md", b"before")])?;
    world.start_watching()?;
    let before = world.cursor();
    world.write(0, "note.md", b"draft")?;
    world.save_during_push(0, stage, "note.md", &[b"draft 2", latest])?;
    world.run_until_idle()?;
    assert_eq!(world.expect_files(&[("note.md", latest)])?, ids);
    assert_eq!(world.cursor(), before + commits);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn autosaves_during_a_new_files_first_upload_keep_one_history() -> Result<()> {
    let mut world = World::pair()?;
    world.start_watching()?;
    world.write(0, "new.md", b"draft")?;
    world.save_during_push(0, UploadStage::Upload, "new.md", &[b"new text"])?;
    world.run_until_idle()?;
    world.expect_files(&[("new.md", b"new text")])?;
    assert_eq!(world.cursor(), 1);
    world.expect_stable()?;
    Ok(())
}

#[test]
fn undo_during_upload_keeps_the_original_transfer() -> Result<()> {
    let mut world = World::pair()?;
    world.start_watching()?;
    world.write(0, "new.md", b"draft")?;
    world.save_during_push(0, UploadStage::Upload, "new.md", &[b"changed", b"draft"])?;
    world.run_until_idle()?;
    world.expect_files(&[("new.md", b"draft")])?;
    assert_eq!(world.cursor(), 1);
    assert_eq!(world.writes(), (1, 1, 1));
    world.expect_stable()?;
    Ok(())
}
