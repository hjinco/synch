use super::*;
use crate::blob::StoredBytes;
use crate::{
    push::{
        blocked::UploadBlock,
        v2::admission::UploadResult,
        v2::payload::{
            self,
            fixture::{Fake, sha},
        },
        v2::{
            Open, Staged, WholeFile, prepare,
            uploads::{PendingPut, ReadyContent, Uploads, Verified},
        },
    },
    test_support::Gate,
};
use serde_json::{from_value, json};
use std::{
    cell::Cell,
    collections::{BTreeSet, HashSet},
    rc::Rc,
};

mod transfers;

type Corrupt = fn(&mut Vec<serde_json::Value>);

#[derive(Default)]
struct Vault<'a> {
    // Only transfer scenarios need real hashing, encryption and upload retries.
    files: &'a [Fake],
    staged: RefCell<HashMap<usize, Rc<payload::Upload<&'a Fake>>>>,
    uploads: Uploads,
    missing: Cell<bool>,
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
    missing_marker: bool,
    keep_restored: bool,
    pressure: bool,
    gap: u64,
    reject: Option<usize>,
    fail_repair: bool,
    invalid_revision: Option<u64>,
    base_revisions: HashMap<usize, u64>,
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
impl<'a> Vault<'a> {
    fn new(n: usize) -> Self {
        let v = Self {
            pending: RefCell::new((0..n).collect()),
            ..Self::default()
        };
        v.timer.close();
        v
    }
    fn with_files(files: &'a [Fake]) -> Self {
        Self {
            files,
            ..Self::new(files.len())
        }
    }

    fn attempts(&self) -> Vec<usize> {
        self.files.iter().map(|file| file.attempts.get()).collect()
    }

    fn header(&self, id: usize) -> serde_json::Value {
        let delete = self.restored == Some(id);
        let hash = self
            .files
            .get(id)
            .map(|host| sha(&host.file))
            .unwrap_or_else(|| "hash".into());
        let path = if self.blocked == Some(id) {
            "bad:name.md".into()
        } else {
            format!("{id}.md")
        };
        let hash = (!delete).then_some(hash);
        json!({"entryId":id.to_string(),"mutationId":id.to_string(),"op":if delete{"delete"}else{"upsert"},
            "baseRevision":self.base_revisions.get(&id).copied().unwrap_or(0),"blobId":(!delete).then(||id.to_string()),"hash":hash,"metadataHash":hash,
            "path":path})
    }
    async fn reconcile(&self) -> Result<(), String> {
        assert!(self.owned.borrow().is_empty());
        if !self.keep_restored {
            self.pending.borrow_mut().remove(&self.restored.unwrap());
        }
        Ok(())
    }
    fn run(&self) -> impl Future<Output = Result<PushResult, String>> {
        PushService::new(self.cursor.get(), vec![], None)
            .push_pending(self, async || self.reconcile().await)
    }
    fn finish(&self) -> PushResult {
        let result = self
            .run()
            .now_or_never()
            .expect("unexpected suspension")
            .unwrap();
        assert!(self.owned.borrow().is_empty());
        assert!(self.staged.borrow().is_empty());
        result
    }
}
impl FileIo for Vault<'_> {
    type File = usize;
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn authenticate(&self, _: &usize) -> Result<(), String> {
        Ok(())
    }
    fn mutation_id(&self, id: &usize) -> String {
        id.to_string()
    }
    fn failed(&self, id: &usize, reason: &str) -> Result<(), String> {
        self.errors.borrow_mut().push((*id, reason.into()));
        Ok(())
    }
    fn release(&self, id: &usize) {
        assert!(self.owned.borrow_mut().remove(id));
        if let Some(upload) = self.staged.borrow_mut().remove(id) {
            upload.release();
        }
        self.released.borrow_mut().push(*id);
    }
}

impl WholeFile for Vault<'_> {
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
    async fn size(&self, _: &usize) -> Result<Option<StoredBytes>, String> {
        Ok(None)
    }
    async fn block(&self, id: &usize, block: UploadBlock) -> Result<(), String> {
        assert_eq!(block, UploadBlock::IncompatiblePath);
        self.pending.borrow_mut().remove(id);
        Ok(())
    }
    async fn prepare(
        &self,
        id: &usize,
        plan: prepare::UploadPlan<'_>,
        _: &Admission,
    ) -> Result<Staged, String> {
        assert!(!plan.reuse_base && plan.retain_ciphertext);
        if let Some(host) = self.files.get(*id) {
            let upload = payload::Upload::reserve(
                host,
                payload::Request {
                    path: plan.path,
                    identity: plan.identity,
                    metadata: "metadata",
                    source: payload::SourceInfo {
                        bytes: Some(crate::blob::LogicalBytes(host.file.len() as f64)),
                        mtime: None,
                    },
                    file_limit: sync_content::upload::V2FileLimit::from_policy(0),
                },
                (),
            )
            .await?;
            let upload = Rc::new(upload);
            assert!(
                self.staged
                    .borrow_mut()
                    .insert(*id, upload.clone())
                    .is_none()
            );
            return Ok(
                match self
                    .uploads
                    .prepare(
                        upload.as_ref(),
                        "vault",
                        plan.identity.blob_id(),
                        plan.reuse_base,
                        plan.retain_ciphertext,
                    )
                    .await?
                {
                    UploadResult::Ready(Verified::Put(put)) => Staged::Pending(put),
                    UploadResult::Ready(Verified::Reuse(proof)) => {
                        Staged::Ready(upload.ready(&from_value(self.header(*id)).unwrap(), proof))
                    }
                    other => panic!("Unexpected file verification: {other:?}"),
                },
            );
        }
        Ok(if self.retry {
            Staged::Retry
        } else {
            Staged::Ready(ReadyContent {
                mutation_id: id.to_string(),
                entry_id: id.to_string(),
                base_revision: self.base_revisions.get(id).copied().unwrap_or(0),
                reference: sync_content::ContentRef::WholeV2(plan.identity.blob_id().into()),
                hash: plan.identity.hash().into(),
                proof: crate::push::v2::uploads::PublicationProof::Uploaded,
            })
        })
    }
    async fn upload(&self, id: &usize, put: PendingPut) -> Result<Staged, String> {
        let upload = self.staged.borrow()[id].clone();
        Ok(
            match self.uploads.upload(upload.as_ref(), put, || Ok(())).await? {
                UploadResult::Ready(proof) => {
                    Staged::Ready(upload.ready(&from_value(self.header(*id)).unwrap(), proof))
                }
                UploadResult::Quota => Staged::Quota,
                other => panic!("Unexpected PUT result: {other:?}"),
            },
        )
    }
}
impl QueueIo for Vault<'_> {
    fn interrupted(&self) -> Result<bool, String> {
        Ok(self.interrupt.get())
    }
    fn memory_waiting(&self) -> Result<bool, String> {
        Ok(self.pressure)
    }
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, String> {
        assert!(!ids.is_empty());
        if self.missing_marker {
            return Ok(vec![]);
        }
        Ok(ids
            .iter()
            .map(|id| self.deferred.is_some_and(|n| id == &n.to_string()))
            .collect())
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
    async fn page(
        &self,
        ids: Vec<String>,
        limit: usize,
    ) -> Result<Vec<(Candidate, usize)>, String> {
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
        Ok(rows)
    }
    fn delay(&self, ms: u32) -> LocalBoxFuture<'_, ()> {
        assert_eq!(ms, 100);
        self.timer.wait().boxed_local()
    }
    async fn still_pending(&self, file: &usize) -> Result<bool, String> {
        assert_eq!(Some(*file), self.restored);
        Ok(self.pending.borrow().contains(file))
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
impl Commit for Vault<'_> {
    type Verification = ();
    async fn verify(
        &self,
        files: &[Submission<'_, Self>],
    ) -> Result<(Vec<Option<Deferral>>, ()), String> {
        Ok((
            files
                .iter()
                .map(|submission| {
                    (self.restored == Some(*submission.file)).then_some(Deferral::Restored)
                })
                .collect(),
            (),
        ))
    }
    async fn send(&self, batch: &[Submission<'_, Self>], _: ()) -> Result<Vec<Reply>, String> {
        let files: Vec<_> = batch
            .iter()
            .map(|submission| {
                assert_eq!(
                    submission.publication.request().mutation_id,
                    self.mutation_id(submission.file)
                );
                *submission.file
            })
            .collect();
        assert!(!files.is_empty() && files.len() <= 100);
        self.sent.borrow_mut().push(files.clone());
        self.send.wait().await;
        if self.fail_send {
            return Err("disconnected".into());
        }
        let mut replies: Vec<_> = files
            .iter()
            .rev()
            .map(|&id| {
                let mut row = self.header(id);
                if self.missing.get() {
                    row["status"] = json!("rejected");
                    row["code"] = json!("blob_not_staged");
                } else if self.fail_repair && id == 1 {
                    row["status"] = json!("rejected");
                    row["code"] = json!("unavailable");
                } else if self.reject == Some(id) {
                    row["status"] = json!("rejected");
                    row["code"] = json!("stale_revision");
                    row["expectedBaseRevision"] = json!(1);
                    row["receivedBaseRevision"] = json!(0);
                } else {
                    row["status"] = json!("accepted");
                    row["revision"] = json!(self.invalid_revision.unwrap_or_else(|| {
                        self.base_revisions.get(&id).copied().unwrap_or(0) + 1
                    }));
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
        self.uploads.forget("vault", id);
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
            assert_eq!(
                revision,
                self.base_revisions.get(&id).copied().unwrap_or(0) + 1
            );
            assert!(self.owned.borrow().contains(&id));
            if !self.files.is_empty() {
                assert!(self.staged.borrow()[&id].ciphertext().is_some());
            }
            assert!(self.pending.borrow_mut().remove(&id));
            self.persisted.borrow_mut().push(id);
        }
        Ok(())
    }
    async fn repair(
        &self,
        id: &usize,
        error: &ServerRejection,
        action: Action,
    ) -> Result<bool, String> {
        if self.missing.get() {
            assert!(matches!(action, Action::Fail));
            return Err("blob_not_staged".into());
        }
        assert!(self.fail_repair && matches!(action, Action::Fail));
        assert_eq!((*id, error.code.as_str()), (1, "unavailable"));
        assert_eq!(*self.persisted.borrow(), [0]);
        Err("unavailable".into())
    }
    async fn progress(&self, snapshot: crate::Progress) -> Result<(), String> {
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
    assert!(!v.finish().has_more);
    assert!(v.sent.borrow().is_empty());
}

#[test]
fn priority_does_not_override_a_deferred_remote_path() {
    let v = Vault {
        deferred: Some(0),
        ..Vault::new(2)
    };
    let done = PushService::new(0, vec!["0".into()], None)
        .push_pending(&v, async || v.reconcile().await)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(*v.opened.borrow(), [1]);
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0]));
    assert_eq!(done.mutations_pushed, 1);
    assert!(!done.has_more);
}

#[test]
fn priority_then_more_than_a_thousand_reordered_replies_checkpoint_after_release() {
    let v = Vault::new(1005);
    let done = PushService::new(0, vec!["2".into(), "1".into(), "2".into()], None)
        .push_pending(&v, async || v.reconcile().await)
        .now_or_never()
        .unwrap()
        .unwrap();
    let sent = v.sent.borrow();
    assert_eq!(sent[0], [2, 1]);
    assert_eq!(sent[1][0], 0);
    assert!(sent[1..].iter().flatten().all(|id| ![1, 2].contains(id)));
    assert_eq!(done.mutations_pushed, 1005);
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
    assert_eq!(done.cursor, 2);
    assert!(done.should_pull_after_push);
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
            v.read.open();
        }
        assert!(run.now_or_never().unwrap().unwrap().has_more);
        assert!(v.opened.borrow().is_empty());
    }
}

#[test]
fn timer_flushes_while_a_reader_is_slow_and_workers_replenish_during_commit() {
    let v = Vault::new(125);
    v.first.close();
    v.send.close();
    let mut run = std::pin::pin!(
        PushService::new(0, vec![], Some(2)).push_pending(&v, async || v.reconcile().await)
    );
    assert!(run.as_mut().now_or_never().is_none());
    assert!(v.sent.borrow().is_empty());
    v.timer.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert!(!v.sent.borrow().is_empty());
    assert_eq!(v.opened.borrow().len(), 100);
    v.send.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(v.persisted.borrow().len(), 124);
    v.first.open();
    assert_eq!(run.now_or_never().unwrap().unwrap().mutations_pushed, 125);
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
    v.first.open();
    assert_eq!(run.now_or_never().unwrap().err().unwrap(), "disconnected");
    assert_eq!(*v.released.borrow(), [1, 0]);
    assert!(v.owned.borrow().is_empty());
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0, 1]));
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
    assert_eq!(v.finish().mutations_pushed, 2);
    v.completed.borrow_mut().sort_unstable();
    assert_eq!(*v.completed.borrow(), [0, 1]);
    assert!(v.pending.borrow().is_empty());
    assert_eq!(v.cursor.get(), 2);
}

#[test]
fn failed_transaction_replays_the_same_batch_before_checkpointing() {
    let mut v = Vault {
        fail_write: true,
        gap: 7,
        ..Vault::new(2)
    };
    v.cursor.set(7);
    assert_eq!(
        v.run().now_or_never().unwrap().err().unwrap(),
        "transaction failed"
    );
    assert!(!v.forgotten.borrow().is_empty());
    assert_eq!(v.pending.borrow().len(), 2);
    assert_eq!(v.cursor.get(), 7);
    assert!(v.owned.borrow().is_empty());
    assert!(v.completed.borrow().is_empty());
    v.fail_write = false;
    assert_eq!(v.finish().mutations_pushed, 2);
    assert_eq!(*v.sent.borrow(), [vec![0, 1], vec![0, 1]]);
    assert_eq!(v.cursor.get(), 9);
    assert!(v.pending.borrow().is_empty());
}

#[test]
fn deferred_middle_delete_keeps_reversed_replies_with_their_files() {
    let v = Vault {
        restored: Some(1),
        base_revisions: HashMap::from([(0, 4), (2, 9)]),
        ..Vault::new(3)
    };
    assert_eq!(v.finish().mutations_pushed, 2);
    assert_eq!(*v.sent.borrow(), [vec![0, 2]]);
    // The fake server replies in reverse order. persist checks each file's revision.
    assert_eq!(*v.persisted.borrow(), [0, 2]);
    assert_eq!(*v.errors.borrow(), [(1, "delete_restored".into())]);
}

#[test]
fn send_failure_only_marks_files_that_survived_verification() {
    let v = Vault {
        restored: Some(1),
        fail_send: true,
        ..Vault::new(3)
    };
    v.cursor.set(7);
    assert_eq!(
        v.run().now_or_never().unwrap().err().unwrap(),
        "disconnected"
    );
    assert_eq!(*v.sent.borrow(), [vec![0, 2]]);
    assert_eq!(
        *v.errors.borrow(),
        [
            (1, "delete_restored".into()),
            (0, "commit_failed".into()),
            (2, "commit_failed".into()),
        ]
    );
    assert!(v.persisted.borrow().is_empty());
    assert!(v.completed.borrow().is_empty());
    assert!(v.owned.borrow().is_empty());
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0, 1, 2]));
    assert_eq!(v.cursor.get(), 7);
}

#[test]
fn restored_deletes_reconcile_after_release_and_blocked_files_never_send() {
    let v = Vault {
        restored: Some(0),
        blocked: Some(1),
        ..Vault::new(3)
    };
    let done = v.finish();
    assert!(done.has_more);
    assert_eq!(*v.persisted.borrow(), [2]);
    assert!(v.errors.borrow().contains(&(1, "incompatible_path".into())));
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
    assert!(done.should_pull_after_push);
    assert!(done.has_more);
    assert_eq!(done.mutations_requeued, 1);
    assert_eq!(done.stale_mutations[0].entry_id, "0");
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
    let mut run = std::pin::pin!(
        PushService::new(0, vec![], Some(2)).push_pending(&v, async || v.reconcile().await)
    );
    assert!(run.as_mut().now_or_never().is_none());
    v.timer.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.sent.borrow(), [vec![0, 1]]);
    v.later.open();
    assert!(run.as_mut().now_or_never().is_none());
    assert_eq!(*v.opened.borrow(), [0, 1, 2, 3]);
    v.persist.open();
    let done = run.now_or_never().unwrap().unwrap();
    assert!(done.should_pull_after_push);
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

#[test]
fn incomplete_marker_lookup_never_admits_priority_or_ordinary_uploads() {
    for priority in [vec![], vec!["0".into()]] {
        let v = Vault {
            missing_marker: true,
            ..Vault::new(1)
        };
        let result = PushService::new(0, priority, None)
            .push_pending(&v, async || v.reconcile().await)
            .now_or_never()
            .unwrap();
        assert_eq!(
            result.err().unwrap(),
            "Deferred file lookup returned the wrong number of entries"
        );
        assert!(v.opened.borrow().is_empty());
        assert!(v.sent.borrow().is_empty());
        assert_eq!(*v.pending.borrow(), BTreeSet::from([0]));
    }
}

#[test]
fn restored_delete_stalls_if_the_scan_leaves_the_same_mutation_pending() {
    let v = Vault {
        restored: Some(0),
        keep_restored: true,
        ..Vault::new(1)
    };
    assert_eq!(v.run().now_or_never().unwrap().err().unwrap(), "stalled");
    assert!(v.sent.borrow().is_empty());
    assert_eq!(*v.pending.borrow(), BTreeSet::from([0]));
    assert_eq!(v.cursor.get(), 0);
}
