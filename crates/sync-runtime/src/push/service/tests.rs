use super::*;
use serde_json::{from_value, json};
use std::{
    cell::Cell,
    collections::{BTreeSet, HashSet},
    task::Waker,
};

// A deterministic store and session. Gates let tests suspend one operation,
// drive the other workers to quiescence and inspect ownership before resuming.
#[derive(Default)]
struct Gate(RefCell<Option<Vec<Waker>>>);
impl Gate {
    fn close(&self) {
        self.0.replace(Some(vec![]));
    }
    fn release(&self) {
        if let Some(waiters) = self.0.take() {
            for w in waiters {
                w.wake()
            }
        }
    }
    async fn wait(&self) {
        poll_fn(|cx| match self.0.borrow_mut().as_mut() {
            Some(waiters) => {
                waiters.push(cx.waker().clone());
                Poll::Pending
            }
            None => Poll::Ready(()),
        })
        .await
    }
}

type Corrupt = fn(&mut Vec<serde_json::Value>);

#[derive(Default)]
struct Vault {
    pending: RefCell<BTreeSet<usize>>,
    owned: RefCell<HashSet<usize>>,
    peak: Cell<usize>,
    opened: RefCell<Vec<usize>>,
    released: RefCell<Vec<usize>>,
    sent: RefCell<Vec<Vec<usize>>>,
    persisted: RefCell<Vec<usize>>,
    completed: RefCell<Vec<usize>>,
    reports: RefCell<Vec<(bool, usize, usize)>>,
    forgotten: RefCell<Vec<String>>,
    errors: RefCell<Vec<(usize, String)>>,
    cursor: Cell<u64>,
    interrupt: Cell<bool>,
    deferred: Option<usize>,
    pressure: bool,
    gap: u64,
    reject: Option<usize>,
    fail_repair: bool,
    invalid_revision: Option<u64>,
    quota: Option<usize>,
    restored: Option<usize>,
    blocked: Option<usize>,
    retry: bool,
    fail_write: bool,
    corrupt_reply: Cell<Option<Corrupt>>,
    fail_send: bool,
    read: Gate,
    first: Gate,
    later: Gate,
    send: Gate,
    persist: Gate,
    timer: Gate,
}
impl Vault {
    fn new(n: usize) -> Self {
        let v = Self {
            pending: RefCell::new((0..n).collect()),
            ..Self::default()
        };
        v.timer.close();
        v
    }
    fn header(&self, id: usize) -> serde_json::Value {
        let delete = self.restored == Some(id);
        json!({"entryId":id.to_string(),"mutationId":id.to_string(),"op":if delete{"delete"}else{"upsert"},
            "baseRevision":0,"blobId":id.to_string(),"hash":"hash","metadataHash":"hash",
            "path":if self.blocked==Some(id){"bad:name.md"}else{"file.md"}})
    }
    fn run(&self) -> impl Future<Output = Result<PushReport, String>> {
        PushService::new(0, vec![], None).push_pending(self)
    }
    fn finish(&self) -> PushReport {
        let result = self
            .run()
            .now_or_never()
            .expect("unexpected suspension")
            .unwrap();
        assert!(self.owned.borrow().is_empty());
        result
    }
}
impl Upload for Vault {
    type File = usize;
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn authenticate(&self, _: &usize) -> Result<(), String> {
        Ok(())
    }
    fn mutation_id(&self, id: &usize) -> Result<String, String> {
        Ok(id.to_string())
    }
    async fn open(&self, id: &usize) -> Result<Open, String> {
        assert!(self.owned.borrow_mut().insert(*id));
        self.peak
            .set(self.peak.get().max(self.owned.borrow().len()));
        self.opened.borrow_mut().push(*id);
        if *id == 0 {
            self.first.wait().await
        }
        if *id >= 2 {
            self.later.wait().await;
        }
        Ok(Open::Inspect(from_value(self.header(*id)).unwrap()))
    }
    async fn size(&self, _: &usize) -> Result<Option<u64>, String> {
        Ok(None)
    }
    async fn block(&self, id: &usize, bytes: Option<u64>) -> Result<(), String> {
        assert_eq!(bytes, None);
        self.pending.borrow_mut().remove(id);
        Ok(())
    }
    async fn stage(&self, id: &usize, reuse: bool, retain: bool) -> Result<Staged, String> {
        assert!(!reuse && retain);
        Ok(if self.retry {
            Staged::Retry
        } else if self.quota == Some(*id) {
            Staged::Quota
        } else {
            Staged::Ready
        })
    }
    fn failed(&self, id: &usize, reason: &str) -> Result<(), String> {
        self.errors.borrow_mut().push((*id, reason.into()));
        Ok(())
    }
    fn release(&self, id: &usize) {
        assert!(self.owned.borrow_mut().remove(id));
        self.released.borrow_mut().push(*id);
    }
}
impl QueueIo for Vault {
    fn interrupted(&self) -> Result<bool, String> {
        Ok(self.interrupt.get())
    }
    fn memory_waiting(&self) -> Result<bool, String> {
        Ok(self.pressure)
    }
    async fn deferred(&self, id: &str) -> Result<bool, String> {
        Ok(self.deferred.is_some_and(|n| id == n.to_string()))
    }
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, usize)>, String> {
        self.read.wait().await;
        let n = id.parse().unwrap();
        Ok(self.pending.borrow().contains(&n).then(|| {
            (
                Candidate {
                    entry_id: id.into(),
                    blocked: false,
                },
                n,
            )
        }))
    }
    async fn page(&self, ids: Vec<String>, limit: usize) -> Result<Page<usize>, String> {
        self.read.wait().await;
        let rows = self
            .pending
            .borrow()
            .iter()
            .copied()
            .filter(|id| !ids.contains(&id.to_string()))
            .take(limit)
            .map(|id| {
                (
                    Candidate {
                        entry_id: id.to_string(),
                        blocked: false,
                    },
                    id,
                )
            })
            .collect();
        Ok(Page {
            rows,
            deferred: self.deferred.map(|id| id.to_string()).into_iter().collect(),
        })
    }
    fn delay(&self, ms: u32) -> LocalBoxFuture<'_, ()> {
        assert_eq!(ms, 100);
        self.timer.wait().boxed_local()
    }
    async fn reconcile(&self, restored: &[usize]) -> Result<bool, String> {
        assert!(self.owned.borrow().is_empty());
        assert_eq!(restored, [self.restored.unwrap()]);
        Ok(true)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), String> {
        assert!(self.owned.borrow().is_empty());
        self.cursor.set(cursor);
        Ok(())
    }
    fn stalled(&self) -> String {
        "stalled".into()
    }
}
impl Commit for Vault {
    type Verification = ();
    async fn verify(&self, files: &[usize]) -> Result<(Vec<Option<Deferral>>, ()), String> {
        Ok((
            files
                .iter()
                .map(|id| (self.restored == Some(*id)).then_some(Deferral::Restored))
                .collect(),
            (),
        ))
    }
    async fn send(&self, files: &[usize], _: ()) -> Result<Vec<Reply>, String> {
        assert!(!files.is_empty() && files.len() <= 100);
        self.sent.borrow_mut().push(files.to_vec());
        self.send.wait().await;
        if self.fail_send {
            return Err("disconnected".into());
        }
        let mut replies: Vec<_> = files
            .iter()
            .rev()
            .map(|&id| {
                let mut row = self.header(id);
                if self.fail_repair && id == 1 {
                    row["status"] = json!("rejected");
                    row["code"] = json!("unavailable");
                } else if self.reject == Some(id) {
                    row["status"] = json!("rejected");
                    row["code"] = json!("stale_revision");
                    row["expected"] = json!(1);
                    row["received"] = json!(0);
                } else {
                    row["status"] = json!("accepted");
                    row["revision"] = json!(self.invalid_revision.unwrap_or(1));
                    row["cursor"] = json!(self.gap + id as u64 + 1);
                }
                row
            })
            .collect();
        if let Some(corrupt) = self.corrupt_reply.take() {
            corrupt(&mut replies);
        }
        Ok(replies
            .into_iter()
            .map(|row| from_value(row).unwrap())
            .collect())
    }
    fn forget(&self, id: &str) -> Result<(), String> {
        self.forgotten.borrow_mut().push(id.into());
        Ok(())
    }
    fn end_transfer(&self, _: &usize, _: bool) -> Result<(), String> {
        Ok(())
    }
    fn completed(&self, id: &usize, _: u64) -> Result<(), String> {
        assert!(self.persisted.borrow().contains(id));
        self.completed.borrow_mut().push(*id);
        Ok(())
    }
    async fn persist(&self, accepted: &[(usize, u64)]) -> Result<(), String> {
        self.persist.wait().await;
        if self.fail_write {
            return Err("transaction failed".into());
        }
        for &(id, revision) in accepted {
            assert_eq!(revision, 1);
            assert!(self.owned.borrow().contains(&id));
            assert!(self.pending.borrow_mut().remove(&id));
            self.persisted.borrow_mut().push(id);
        }
        Ok(())
    }
    async fn repair(&self, id: &usize, reply: usize, action: Action) -> Result<bool, String> {
        assert!(self.fail_repair && matches!(action, Action::Fail));
        assert_eq!((*id, reply), (1, 0));
        assert_eq!(*self.persisted.borrow(), [0]);
        Err("unavailable".into())
    }
    async fn progress(&self, snapshot: crate::pull::Progress) -> Result<(), String> {
        self.reports.borrow_mut().push((
            snapshot.total_known,
            snapshot.completed_entries,
            snapshot.total_entries,
        ));
        Ok(())
    }
}

#[test]
fn empty_queue_never_contacts_session() {
    let v = Vault::new(0);
    assert!(!v.finish().result.has_more);
    assert!(v.sent.borrow().is_empty());
}

#[test]
fn priority_does_not_override_a_deferred_remote_path() {
    let v = Vault {
        deferred: Some(0),
        ..Vault::new(2)
    };
    let done = PushService::new(0, vec!["0".into()], None)
        .push_pending(&v)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(*v.opened.borrow(), [1]);
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0]));
    assert_eq!(done.result.mutations_pushed, 1);
    assert!(!done.result.has_more);
}

#[test]
fn priority_then_more_than_a_thousand_reordered_replies_checkpoint_after_release() {
    let v = Vault::new(1005);
    let done = PushService::new(0, vec!["2".into(), "1".into(), "2".into()], None)
        .push_pending(&v)
        .now_or_never()
        .unwrap()
        .unwrap();
    let sent = v.sent.borrow();
    assert_eq!(sent[0], [2, 1]);
    assert_eq!(sent[1][0], 0);
    assert!(sent[1..].iter().flatten().all(|id| ![1, 2].contains(id)));
    assert_eq!(done.result.mutations_pushed, 1005);
    assert_eq!(v.cursor.get(), 1005);
    assert!(v.peak.get() <= 100);
    assert_eq!(v.released.borrow().len(), 1005);
    let reports = v.reports.borrow();
    let (last, batches) = reports.split_last().unwrap();
    assert!(batches.len() > 1);
    assert!(
        batches
            .iter()
            .all(|(sealed, done, total)| !sealed && done <= total)
    );
    assert_eq!(*last, (true, 1005, 1005));
}

#[test]
fn gap_reports_highest_without_advancing_checkpoint() {
    let v = Vault {
        gap: 1,
        ..Vault::new(1)
    };
    let done = v.finish();
    assert_eq!(done.result.cursor, 2);
    assert!(done.result.should_pull_after_push);
    assert_eq!(v.cursor.get(), 0);
}

#[test]
fn pull_before_or_during_selection_leaves_pending_work_visible() {
    for during in [false, true] {
        let v = Vault::new(1);
        v.interrupt.set(!during);
        if during {
            v.read.close()
        }
        let mut run = std::pin::pin!(v.run());
        if during {
            assert!(run.as_mut().now_or_never().is_none());
            v.interrupt.set(true);
            v.read.release();
        }
        assert!(run.now_or_never().unwrap().unwrap().result.has_more);
        assert!(v.opened.borrow().is_empty());
    }
}

#[test]
fn timer_flushes_while_a_reader_is_slow_and_workers_replenish_during_commit() {
    let v = Vault::new(125);
    v.first.close();
    v.send.close();
    let mut run = std::pin::pin!(PushService::new(0, vec![], Some(2)).push_pending(&v));
    assert!(run.as_mut().now_or_never().is_none());
    assert!(v.sent.borrow().is_empty());
    v.timer.release();
    assert!(run.as_mut().now_or_never().is_none());
    assert!(!v.sent.borrow().is_empty());
    assert_eq!(v.opened.borrow().len(), 100);
    v.send.release();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.persisted.borrow().len(), 124);
    v.first.release();
    assert_eq!(
        run.now_or_never().unwrap().unwrap().result.mutations_pushed,
        125
    );
    assert_eq!(v.cursor.get(), 125);
}

#[test]
fn pressure_flushes_without_timer_and_failed_commit_releases_before_join() {
    let v = Vault {
        pressure: true,
        fail_send: true,
        ..Vault::new(2)
    };
    v.first.close();
    let mut run = std::pin::pin!(v.run());
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.released.borrow(), [1]);
    v.first.release();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "disconnected");
    assert_eq!(*v.released.borrow(), [1, 0]);
    assert_eq!(v.cursor.get(), 0);
}

#[test]
fn ambiguous_replies_leave_the_whole_batch_available_for_replay() {
    let cases: [(Corrupt, &str); 5] = [
        (
            |rows| rows.push(rows[0].clone()),
            "Duplicate push commit result.",
        ),
        (
            |rows| rows[0]["entryId"] = rows[1]["entryId"].clone(),
            "Push commit result belongs to another entry.",
        ),
        (
            |rows| {
                rows.pop();
            },
            "Commit batch did not include 0.",
        ),
        (
            |rows| {
                let mut extra = rows[0].clone();
                extra["mutationId"] = json!("unrequested");
                rows.push(extra);
            },
            "Unexpected push commit result.",
        ),
        (
            |rows| rows[0]["cursor"] = json!(1_u64 << 53),
            "Invalid accepted push cursor.",
        ),
    ];
    let v = Vault::new(2);
    for (corrupt, message) in cases {
        v.corrupt_reply.set(Some(corrupt));
        assert_eq!(v.run().now_or_never().unwrap().err().unwrap(), message);
        assert!(v.forgotten.borrow().is_empty());
        assert!(v.persisted.borrow().is_empty());
        assert!(v.completed.borrow().is_empty());
        assert_eq!(v.pending.borrow().len(), 2);
        assert_eq!(v.cursor.get(), 0);
        assert!(v.owned.borrow().is_empty());
    }
    assert_eq!(v.finish().result.mutations_pushed, 2);
    v.completed.borrow_mut().sort_unstable();
    assert_eq!(*v.completed.borrow(), [0, 1]);
    assert!(v.pending.borrow().is_empty());
    assert_eq!(v.cursor.get(), 2);
}

#[test]
fn failed_transaction_cannot_checkpoint() {
    let v = Vault {
        fail_write: true,
        ..Vault::new(2)
    };
    assert_eq!(
        v.run().now_or_never().unwrap().err().unwrap(),
        "transaction failed"
    );
    assert!(!v.forgotten.borrow().is_empty());
    assert_eq!(v.pending.borrow().len(), 2);
    assert_eq!(v.cursor.get(), 0);
    assert!(v.owned.borrow().is_empty());
}

#[test]
fn quota_commits_only_the_prefix_and_releases_later_files() {
    let v = Vault {
        quota: Some(1),
        ..Vault::new(3)
    };
    let done = v.finish();
    assert!(
        done.result.stop_reason == Some(StopReason::StorageQuotaExceeded) && done.result.has_more
    );
    assert_eq!(*v.persisted.borrow(), [0]);
    assert_eq!(v.released.borrow().len(), 3);
}

#[test]
fn restored_deletes_reconcile_after_release_and_blocked_files_never_send() {
    let v = Vault {
        restored: Some(0),
        blocked: Some(1),
        ..Vault::new(3)
    };
    let done = v.finish();
    assert!(done.blocked && done.result.has_more);
    assert_eq!(*v.persisted.borrow(), [2]);
}

#[test]
fn repeated_requeue_reports_no_progress() {
    let v = Vault {
        retry: true,
        ..Vault::new(1)
    };
    assert_eq!(v.run().now_or_never().unwrap().err().unwrap(), "stalled");
    assert_eq!(*v.opened.borrow(), [0, 0]);
    assert!(v.sent.borrow().is_empty());
}

#[test]
fn mixed_stale_reply_preserves_the_gap_and_requests_pull() {
    let v = Vault {
        reject: Some(0),
        ..Vault::new(2)
    };
    let done = v.finish();
    assert!(done.result.should_pull_after_push);
    assert!(done.result.has_more);
    assert_eq!(done.result.mutations_requeued, 1);
    assert_eq!(done.result.stale_mutations[0].entry_id, "0");
    assert_eq!(*v.persisted.borrow(), [1]);
    assert_eq!(v.cursor.get(), 0);
}

#[test]
fn stale_reply_stops_admission_while_accepted_sibling_waits_for_storage() {
    let v = Vault {
        reject: Some(0),
        ..Vault::new(6)
    };
    v.later.close();
    v.persist.close();
    let mut run = std::pin::pin!(PushService::new(0, vec![], Some(2)).push_pending(&v));
    assert!(run.as_mut().now_or_never().is_none());
    v.timer.release();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.sent.borrow(), [vec![0, 1]]);
    v.later.release();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.opened.borrow(), [0, 1, 2, 3]);
    v.persist.release();
    let done = run.now_or_never().unwrap().unwrap();
    assert!(done.result.should_pull_after_push);
    assert_eq!(*v.persisted.borrow(), [1]);
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0, 2, 3, 4, 5]));
    assert!(v.owned.borrow().is_empty());
}

#[test]
fn a_later_repair_failure_preserves_accepted_writes_and_leaves_the_cursor_for_replay() {
    let v = Vault {
        fail_repair: true,
        ..Vault::new(2)
    };
    assert_eq!(
        v.run().now_or_never().unwrap().err().unwrap(),
        "unavailable"
    );
    assert_eq!(*v.pending.borrow(), BTreeSet::from([1]));
    assert_eq!(*v.errors.borrow(), [(1, "rejected".to_owned())]);
    assert_eq!(v.cursor.get(), 0);
    assert!(v.owned.borrow().is_empty());
}

#[test]
fn wrong_or_unsafe_revision_fails_before_cache_or_store_effects() {
    for revision in [0, 2, 1 << 53] {
        let v = Vault {
            invalid_revision: Some(revision),
            ..Vault::new(1)
        };
        assert_eq!(
            v.run().now_or_never().unwrap().err().unwrap(),
            "Invalid accepted push revision."
        );
        assert_eq!(*v.errors.borrow(), [(0, "commit_failed".to_owned())]);
        assert!(v.forgotten.borrow().is_empty() && v.persisted.borrow().is_empty());
        assert_eq!(v.cursor.get(), 0);
        assert!(v.owned.borrow().is_empty());
    }
}
