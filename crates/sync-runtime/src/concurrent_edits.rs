//! Exercise edits at the points where a pull can lose track of the on-disk file.
use crate::{
    local::events::Change,
    test_support::sync::{Device, hash, pair},
    transfer::PullMode::Scheduled,
};
use futures_util::FutureExt;

const NOTE: &str = "note.md";
const BASE: &str = "Title\n\noriginal line\n";
const LOCAL: &str = "Title\n\nlocal line\n";
const REMOTE: &str = "Remote title\n\noriginal line\n";
const MERGED: &str = "Remote title\n\nlocal line\n";

fn check_merge(run: impl AsyncFnOnce(&Device)) {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.edit(NOTE, BASE).await;
        a.push().await.unwrap();
        b.pull(Scheduled).await.unwrap();
        let id = b.entry_id(NOTE).await;
        a.edit(NOTE, REMOTE).await;
        a.push().await.unwrap();
        let disk = b.disk();
        disk.trace.writes.borrow_mut().clear();
        run(&b).await;

        assert_eq!(disk.text(NOTE).as_deref(), Some(MERGED));
        assert!(disk.journals.borrow().is_empty());
        assert!(disk.trace.conflicts.borrow().is_empty());
        assert_eq!(b.cursor(), 2);
        let state = disk.state(&id);
        assert_eq!(state["remote"]["revision"], 2);
        assert_eq!(state["dirty"]["baseRevision"], 2);
        assert_eq!(state["dirty"]["hash"], hash(MERGED.as_bytes()));
        // The other device must be able to authenticate the new metadata and decrypt the file.
        assert_eq!(b.push().await.unwrap().mutations_pushed, 1);
        a.pull(Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(MERGED));
        assert_eq!(a.entry_id(NOTE).await, id);
        assert_eq!(b.entry_id(NOTE).await, id);
    })
}

#[test]
fn unobserved_edit_writes_only_the_merge() {
    check_merge(async |b| {
        b.disk().put(NOTE, LOCAL);
        b.pull(Scheduled).await.unwrap();
        assert_eq!(
            *b.disk().trace.writes.borrow(),
            [(NOTE.into(), MERGED.as_bytes().to_vec())]
        );
    })
}

#[test]
fn edits_during_download_survive_with_or_without_a_watcher_notification() {
    for notify in [false, true] {
        check_merge(async |b| {
            let id = b.entry_id(NOTE).await;
            b.download().close();
            let mut pull = Box::pin(b.pull(Scheduled));
            assert!(pull.as_mut().now_or_never().is_none());
            b.disk().put(NOTE, LOCAL);
            if notify {
                b.notify(NOTE, Change::Modify).await;
                assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 1);
            }
            b.download().open();
            pull.await.unwrap();
        })
    }
}

#[test]
fn edit_before_journal_capture() {
    check_merge(async |b| {
        b.disk().edits.save_on_start.replace(Some(LOCAL.into()));
        b.pull(Scheduled).await.unwrap();
    })
}

#[test]
fn edit_after_download_journal_save() {
    check_merge(async |b| {
        let saved = &b.disk().gates.journal_saved;
        saved.close();
        let mut pull = Box::pin(b.pull(Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        b.disk().put(NOTE, LOCAL);
        saved.open();
        pull.await.unwrap();
    })
}

#[test]
fn watcher_edit_after_merge_journal_save() {
    check_merge(async |b| {
        b.edit(NOTE, "Title\n\nearlier edit\n").await;
        let saved = &b.disk().gates.journal_saved;
        saved.close();
        let mut pull = Box::pin(b.pull(Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        b.disk().put(NOTE, LOCAL);
        // Watcher recovery and the pull share path locks. Poll both jobs
        // before releasing the journal write, then let each wake the other.
        let mut jobs = Box::pin(futures_util::future::join(
            pull,
            b.notify(NOTE, Change::Modify),
        ));
        assert!(jobs.as_mut().now_or_never().is_none());
        saved.open();
        let (result, ()) = jobs.await;
        result.unwrap();
    })
}

#[test]
fn stale_scan_cannot_replace_merge() {
    check_merge(async |b| {
        b.edit(NOTE, LOCAL).await;
        b.touch();
        b.disk().gates.scan_read.close();
        let mut scan = Box::pin(b.scan());
        assert!(scan.as_mut().now_or_never().is_none());
        b.pull(Scheduled).await.unwrap();
        b.disk().gates.scan_read.open();
        scan.await.unwrap();
    })
}

#[test]
fn pull_waits_for_the_watcher_commit_before_rebasing_the_edit() {
    check_merge(async |b| {
        let id = b.entry_id(NOTE).await;
        b.touch();
        b.disk().put(NOTE, LOCAL);
        let commit = &b.disk().gates.event_commit;
        commit.close();
        let mut edit = Box::pin(b.notify(NOTE, Change::Modify));
        assert!(edit.as_mut().now_or_never().is_none());
        let mut pull = Box::pin(b.pull(Scheduled));
        assert!(pull.as_mut().now_or_never().is_none());
        assert_eq!(b.disk().state(&id)["remote"]["revision"], 1);
        commit.open();
        edit.await;
        assert_eq!(b.disk().state(&id)["dirty"]["baseRevision"], 1);
        pull.await.unwrap();
    });
}
