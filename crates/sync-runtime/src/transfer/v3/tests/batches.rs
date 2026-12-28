use super::*;
use crate::test_support::run_ready;
use futures_util::FutureExt;
use std::collections::HashMap;

#[derive(Default)]
pub(super) struct Uploads {
    pub enabled: Cell<bool>,
    limit: Cell<Option<usize>>,
    pub queries: Cell<usize>,
    stall_check: Cell<bool>,
    checking: Cell<Option<std::task::Waker>>,
    requests: RefCell<Vec<usize>>,
    statuses: RefCell<HashMap<String, Value>>,
    fault: Cell<Option<&'static str>>,
    commits: RefCell<Vec<usize>>,
    commit_fault: Cell<Option<&'static str>>,
}

impl Uploads {
    pub(super) fn max_items(&self) -> usize {
        self.limit.get().unwrap_or(3)
    }

    pub(super) async fn before_check(&self, path: &str) {
        if path == "batch/4.md" && !self.requests.borrow().is_empty() {
            std::future::poll_fn(|cx| {
                if self.stall_check.get() {
                    self.checking.set(Some(cx.waker().clone()));
                    std::task::Poll::Pending
                } else {
                    std::task::Poll::Ready(())
                }
            })
            .await
        }
    }

    pub(super) fn status(&self, transfer: &str) -> Option<Value> {
        self.statuses.borrow().get(transfer).cloned()
    }

    pub(super) async fn commit(
        &self,
        client: &Client,
        items: &[V3Mutation<'_>],
    ) -> Result<BatchReply, String> {
        self.commits.borrow_mut().push(items.len());
        let fault = self.commit_fault.take();
        if fault == Some("outer_quota") {
            return Err("quota_exceeded".into());
        }
        let mut results = vec![];
        for (i, item) in items.iter().enumerate() {
            let m = serde_json::to_value(item).unwrap();
            let state = client
                .0
                .tables
                .get(m["entryId"].as_str().unwrap())
                .unwrap()
                .state();
            if m.get("transferId").is_some() {
                let pending = state.dirty.as_ref().unwrap();
                assert!(pending.upload_commit());
                assert_eq!(m["mutationId"], pending.mutation_id);
                assert_eq!(m["encryptedMetadata"], pending.encrypted_metadata);
                assert_eq!(m["mutationId"], m["transferId"]);
            } else {
                let pending = state.dirty.as_ref().unwrap();
                assert!(!pending.queued_block());
                assert!(super::super::dispatch::metadata_only(
                    &state,
                    pending.v3.as_deref().unwrap()
                ));
                assert_eq!(m["encryptedMetadata"], pending.encrypted_metadata);
                assert_eq!(m["mutationId"], pending.mutation_id);
            }
            let batch = client.commit(*item).await?;
            let accepted = json!({"status":"accepted","entryId":m["entryId"],"mutationId":m["mutationId"],
                "revision":state.base.revision+1,"cursor":33});
            match (fault, i) {
                (Some("missing"), 0) => {}
                (Some("stale_no_base" | "stale_invalid_base" | "stale_wrong_base"), 0) => {
                    let mut bad = json!({"status":"rejected","entryId":m["entryId"],
                        "mutationId":m["mutationId"], "code":"stale_revision"});
                    if fault == Some("stale_invalid_base") {
                        bad["receivedBaseRevision"] = json!("0");
                        bad["details"] = json!({"receivedBaseRevision":0});
                    } else if fault == Some("stale_wrong_base") {
                        bad["receivedBaseRevision"] = json!(1);
                    }
                    results.push(serde_json::from_value(bad).unwrap());
                }
                (Some("duplicate"), 0) => {
                    results.extend(batch.results);
                    results.push(serde_json::from_value(accepted).unwrap());
                }
                (Some("wrong_revision" | "wrong_entry" | "zero_cursor"), 0) => {
                    let mut bad = accepted;
                    if fault == Some("wrong_entry") {
                        bad["entryId"] = json!(id(888));
                    } else if fault == Some("zero_cursor") {
                        bad["cursor"] = json!(0);
                    } else {
                        bad["revision"] = json!(56);
                    }
                    results.push(serde_json::from_value(bad).unwrap());
                }
                _ => results.extend(batch.results),
            }
        }
        if fault == Some("lost") {
            return Err("lost commit batch".into());
        }
        if fault == Some("stall_two") {
            self.commit_fault.set(Some("stall"));
            return std::future::pending().await;
        }
        if fault == Some("stall") {
            return std::future::pending().await;
        }
        results.reverse();
        if fault == Some("late") {
            client.stages().unwrap().invalidate();
        }
        Ok(BatchReply { results })
    }

    pub(super) async fn execute(
        &self,
        client: &Client,
        frame: &[u8],
        hold: Hold,
    ) -> Result<(u16, Reply<Vec<u8>>), String> {
        assert!(self.enabled.get());
        assert_eq!(&frame[..4], b"SBT2");
        let count = u16::from_be_bytes(frame[4..6].try_into().unwrap()) as usize;
        assert!((2..=self.max_items()).contains(&count));
        self.requests.borrow_mut().push(count);
        let mut offset = 6 + 108 * count;
        client.0.server.pause_note.check().await;
        let fault = self.fault.take();
        let mut results = vec![];
        for i in 0..count {
            let start = 6 + 108 * i;
            let at = |pos: usize| {
                Id::from_bytes(frame[start + pos..start + pos + 16].try_into().unwrap()).unwrap()
            };
            let transfer = at(0);
            let entry = at(32);
            assert_eq!(transfer, at(16));
            let state = client.0.tables.get(&entry.to_string()).unwrap().state();
            assert!(state.dirty.as_ref().unwrap().queued_block());
            let size =
                u32::from_be_bytes(frame[start + 72..start + 76].try_into().unwrap()) as usize;
            let checksum = FileDigest::of(&frame[offset..offset + size]).sha256;
            assert_eq!(checksum, frame[start + 76..start + 108]);
            offset += size;
            let mut result = json!({"transferId":transfer,"mutationId":transfer,"status":"sealed","expiresAt":100000});
            let mut status = json!({"transferId":transfer,"phase":"sealed",
                "root":{"kind":"block","blobId":at(48),"sizeBytes":size,"state":"live"}});
            match (fault, i) {
                (Some("pending" | "open" | "pending_quota"), 0) => {
                    result["status"] = json!("pending");
                    if matches!(fault, Some("open" | "pending_quota")) {
                        status["phase"] = json!("open");
                        status["root"]["state"] = json!("missing");
                    }
                }
                (Some("receipt"), 0) => {
                    result["status"] = json!("receipt");
                    result["revision"] = json!(state.base.revision + 1);
                    result["cursor"] = json!(85);
                }
                (Some("quota" | "pending_quota"), 1) => {
                    result["status"] = json!("rejected");
                    result["code"] = json!("quota_exceeded");
                }
                (Some("quota" | "pending_quota"), 2) => result["status"] = json!("not_attempted"),
                (Some("wrong_id"), 0) => result["mutationId"] = json!(id(999)),
                _ => {}
            }
            if !matches!(
                result["status"].as_str(),
                Some("not_attempted" | "rejected")
            ) {
                self.statuses
                    .borrow_mut()
                    .insert(transfer.to_string(), status);
            }
            results.push(result);
        }
        assert_eq!(offset, frame.len());
        results.reverse();
        match fault {
            Some("stall") => {
                client
                    .0
                    .server
                    .late_body
                    .replace(Some((frame.to_vec(), hold)));
                std::future::pending().await
            }
            Some("lost") => Err("lost batch".into()),
            _ => Ok((200, Reply::Json(json!({"results":results})))),
        }
    }
}

fn uploader(server: &Rc<Server>, count: u32) -> Client {
    uploader_with_budget(server, count, pricing::mobile(64 << 20))
}

fn uploader_with_budget(
    server: &Rc<Server>,
    count: u32,
    budget: ByteBudget<Vec<u8>, String>,
) -> Client {
    let client = Client::with_budget(server, budget);
    client.0.upload_limit.set(u32::MAX.into());
    client.0.cursor.set(32);
    server.batch_put.enabled.set(true);
    for n in 2..2 + count {
        let path = format!("batch/{n}.md");
        let bytes = vec![n as u8; (n as usize - 2) * 1024];
        add_draft(&client, n, &path, &bytes);
    }
    client
}

fn add_draft(client: &Client, n: u32, path: &str, bytes: &[u8]) {
    client.write_at(path, bytes);
    let draft = block_on(
        client
            .blocks()
            .new_draft(id(n), path, FileDigest::of(bytes)),
    )
    .unwrap();
    block_on(client.blocks().write_block(draft)).unwrap();
}

fn hold_http(client: &Client) -> Vec<sync_resources::memory::StageGrant<Vec<u8>, String>> {
    let stages = client.stages().unwrap();
    let targets = client.budget().scheduling_targets().unwrap();
    (0..targets.http_requests)
        .map(|_| {
            block_on(stages.request(
                0,
                sync_resources::memory::Work {
                    priority: Priority::Note,
                    purpose: Purpose::Control,
                    stage: ResourceStage::Http,
                    bytes: 0,
                },
            ))
            .unwrap()
        })
        .collect()
}

fn queue(client: &Client) -> queue::Queue<'_, Client, Memory, Client> {
    let mut queue = client.queue();
    queue.blocks.batches = Some(Default::default());
    queue
}

#[track_caller]
fn wait_for_commits(
    server: &Server,
    mut task: std::pin::Pin<&mut impl Future>,
    expected: usize,
    max_polls: usize,
) {
    for _ in 0..max_polls {
        assert!(task.as_mut().now_or_never().is_none());
        if server.commits.borrow().len() == expected {
            return;
        }
    }
    assert_eq!(server.commits.borrow().len(), expected);
}

#[test]
fn a_single_note_rechecks_upload_permission_after_put() {
    for excluded in [false, true] {
        let server = Rc::default();
        let client = uploader(&server, 1);
        let queue = queue(&client);
        server.pause_note.arm();
        let mut work = Box::pin(queue.push(vec![], || false));
        assert!(work.as_mut().now_or_never().is_none());
        assert!(server.pause_note.waiting.get());
        let pending = client.state();
        assert!(pending.dirty.as_ref().unwrap().queued_block());
        if excluded {
            client.0.excluded.borrow_mut().push("batch/2.md".into());
        } else {
            server.deny_upload.set(true);
        }
        server.pause_note.resume();
        let result = run_ready(work);
        assert!(server.commits.borrow().is_empty());
        assert!(result.is_err());
        assert_eq!(client.state(), pending);
        assert_eq!(client.0.cursor.get(), 32);
        assert!(client.budget().is_idle());
    }
}

#[test]
fn a_single_note_does_not_yield_to_an_empty_batch() {
    let server = Rc::default();
    let client = uploader(&server, 1);
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(server.puts.get(), 1);
    assert_eq!(server.batch_turns.get(), 0);
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn fresh_blocks_commit_after_seal_or_identity_bound_receipt() {
    for fault in [None, Some("pending"), Some("receipt")] {
        let server = Rc::default();
        let client = uploader(&server, 3);
        server.batch_put.fault.set(fault);
        let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
        assert_eq!(
            server.batch_put.queries.get(),
            usize::from(fault == Some("pending"))
        );
        assert_eq!(result.mutations_pushed, 3);
        assert_eq!(*server.batch_put.requests.borrow(), [3]);
        if fault.is_none() {
            assert_eq!(*server.batch_put.commits.borrow(), [3]);
        }
        assert_eq!(server.commits.borrow().len(), 3);
        assert_eq!(client.0.cursor.get(), 33);
        assert_eq!(server.puts.get(), 0);
        assert_eq!(client.budget().usage().reserved, 0.);
    }
}

#[test]
fn compact_uploads_start_with_a_short_request_then_use_the_full_lane() {
    let server = Rc::new(Server::default());
    server.batch_put.limit.set(Some(16));
    let budget = ByteBudget::for_sync(
        sync_resources::memory::ResourceProfile::ObsidianDesktop,
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = uploader_with_budget(&server, 16, budget);
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 16);
    let requests = server.batch_put.requests.borrow();
    assert!(requests[0] <= 4, "{requests:?}");
    assert!(requests[1..].iter().any(|&n| n > 4), "{requests:?}");
    assert_eq!(
        requests.iter().sum::<usize>() + server.puts.get() as usize,
        16
    );
    assert!(client.budget().is_idle());
}

#[test]
fn a_lost_or_mismatched_batch_reply_resends_the_batch_from_drafts() {
    for fault in ["lost", "wrong_id"] {
        let server = Rc::default();
        let client = uploader(&server, 3);
        server.batch_put.fault.set(Some(fault));
        assert!(run_ready(queue(&client).push(vec![], || false)).is_err());
        assert_eq!(client.0.cursor.get(), 32);
        assert!(server.commits.borrow().is_empty());
        for n in 2..5 {
            let state = client.0.tables.get(&id(n).to_string()).unwrap().state();
            assert!(state.dirty.as_ref().unwrap().queued_block());
        }
        let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, 3);
        assert_eq!(*server.batch_put.requests.borrow(), [3, 3]);
        assert_eq!(server.batch_put.queries.get(), 0);
        assert_eq!(server.puts.get(), 0);
        assert_eq!(client.0.cursor.get(), 33);
        assert_eq!(client.budget().usage().reserved, 0.);
    }
}

#[test]
fn open_batch_item_waits_for_recovery_and_does_not_block_sealed_peers() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.batch_put.fault.set(Some("open"));
    assert!(run_ready(queue(&client).push(vec![], || false)).is_err());
    assert_eq!(server.batch_put.queries.get(), 1);
    assert_eq!(server.commits.borrow().len(), 2);
    assert_eq!(client.0.cursor.get(), 32);
    assert_eq!(server.puts.get(), 0);
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn a_batch_quota_stop_prevents_the_prepared_manifest_successor() {
    check_manifest_quota_stop(Quota::Batch);
}

#[test]
fn a_single_put_quota_stop_prevents_the_prepared_manifest_successor() {
    check_manifest_quota_stop(Quota::Put);
}

#[test]
fn a_commit_quota_stop_prevents_the_prepared_manifest_successor() {
    check_manifest_quota_stop(Quota::Commit);
}

#[test]
fn a_batch_commit_quota_stop_preserves_sealed_siblings_and_stops_the_manifest() {
    check_manifest_quota_stop(Quota::BatchCommit);
}

#[test]
fn quota_is_rechecked_after_obtaining_fresh_credentials_for_a_manifest_put() {
    check_manifest_quota_stop(Quota::Refresh);
}

enum Quota {
    Batch,
    Put,
    Commit,
    BatchCommit,
    Refresh,
}

fn check_manifest_quota_stop(source: Quota) {
    let server = Rc::default();
    let client = uploader_with_budget(
        &server,
        0,
        ByteBudget::adaptive(
            sync_resources::memory::ResourceProfile::ObsidianDesktop,
            None,
            Default::default(),
            Default::default(),
            str::to_owned,
        )
        .unwrap(),
    );
    add_draft(&client, 2, PATH, &manifests::sample());
    add_draft(&client, 3, "batch/3.md", &[3]);
    let grouped = matches!(source, Quota::Batch | Quota::BatchCommit);
    server.batch_put.enabled.set(grouped);
    if grouped {
        for n in 4..6 {
            add_draft(&client, n, &format!("batch/{n}.md"), &[n as u8]);
        }
    }
    server.refresh_put.set(matches!(source, Quota::Refresh));
    match source {
        Quota::Batch => server.batch_put.fault.set(Some("pending_quota")),
        Quota::Put | Quota::Refresh => server.reject_note.set(Some("quota_exceeded")),
        Quota::Commit | Quota::BatchCommit => server.reject_once.set(Some("quota_exceeded")),
    }
    let queue = queue(&client);
    server.pause_put.arm();
    server.pause_note.arm();
    let mut push = Box::pin(queue.push(vec![], || false));
    run_ready(std::future::poll_fn(|cx| {
        assert!(push.as_mut().poll(cx).is_pending());
        let transport = client.budget().scheduling_snapshot().unwrap().transport;
        if server.pause_put.waiting.get() && server.pause_note.waiting.get() && transport.queued > 0
        {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    }));
    server.pause_note.resume();
    run_ready(std::future::poll_fn(|cx| {
        assert!(push.as_mut().poll(cx).is_pending());
        if queue.blocks.quota_exceeded() {
            std::task::Poll::Ready(())
        } else {
            std::task::Poll::Pending
        }
    }));
    server.pause_put.resume();
    let result = run_ready(push).unwrap();
    assert!(matches!(
        result.stop_reason,
        Some(crate::driver::StopReason::StorageQuotaExceeded)
    ));
    if matches!(source, Quota::Refresh) {
        assert!(server.manifest.writes.borrow().is_empty());
    } else {
        assert_eq!(*server.manifest.writes.borrow(), ["block"]);
    }
    match source {
        Quota::Commit => assert_eq!(*server.commits.borrow(), [json!(id(3))]),
        Quota::BatchCommit => {
            assert_eq!(server.commits.borrow().len(), 3);
            assert_eq!(result.mutations_pushed, 2);
        }
        _ => assert!(server.commits.borrow().is_empty()),
    }
    assert_eq!(client.budget().usage().reserved, 0.);
    assert!(client.state().dirty.unwrap().queued_block());
}

#[test]
fn quota_stops_admission_and_only_sealed_items_can_commit() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.batch_put.fault.set(Some("quota"));
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert!(matches!(
        result.stop_reason,
        Some(crate::driver::StopReason::StorageQuotaExceeded)
    ));
    assert_eq!(server.commits.borrow().len(), 1);
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(server.puts.get(), 0);
    assert_eq!(
        (2..5)
            .filter(|n| client
                .0
                .tables
                .get(&id(*n).to_string())
                .unwrap()
                .has_pending())
            .count(),
        2
    );
}

#[test]
fn a_pending_item_does_not_mask_quota_or_trigger_more_requests() {
    let server = Rc::default();
    let client = uploader(&server, 6);
    server.batch_put.fault.set(Some("pending_quota"));
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert!(matches!(
        result.stop_reason,
        Some(crate::driver::StopReason::StorageQuotaExceeded)
    ));
    assert!(server.commits.borrow().is_empty());
    assert_eq!(server.batch_put.queries.get(), 0);
    assert_eq!(*server.batch_put.requests.borrow(), [3]);
    assert_eq!(server.puts.get(), 0);
    assert_eq!(client.0.cursor.get(), 32);
    for n in 2..8 {
        assert!(
            client
                .0
                .tables
                .get(&id(n).to_string())
                .unwrap()
                .has_pending()
        );
    }
}

#[test]
fn stalled_batch_keeps_all_payloads_until_detached_io_exits() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.batch_put.fault.set(Some("stall"));
    let queue = queue(&client);
    let mut work = Box::pin(queue.push(vec![], || false));
    server.wait_for_body(work.as_mut());
    let bytes = server.late_body.borrow().as_ref().unwrap().0.len();
    let demand = || client.budget().scheduling_snapshot().unwrap().transport;
    assert_eq!((demand().queued, demand().in_flight), (0, bytes as u64));
    client.stages().unwrap().invalidate();
    assert!(run_ready(work).is_err());
    assert!(client.budget().usage().retained >= 2. * bytes as f64);
    assert_eq!((demand().queued, demand().in_flight), (0, bytes as u64));
    assert!(server.commits.borrow().is_empty());
    drop(server.late_body.take());
    assert_eq!(demand(), Default::default());
    assert_eq!(client.budget().usage().reserved, 0.);
    assert_eq!(
        client.stages().unwrap().pipeline_usage(),
        Default::default()
    );
}

#[test]
fn ambiguous_acknowledgements_keep_only_unconfirmed_upload_commits_and_the_cursor_gap() {
    for fault in [
        "lost",
        "missing",
        "duplicate",
        "wrong_revision",
        "wrong_entry",
        "zero_cursor",
        "stale_no_base",
        "stale_invalid_base",
        "stale_wrong_base",
    ] {
        let server = Rc::default();
        let mut client = uploader(&server, 3);
        let trace = client.start_trace();
        server.batch_put.commit_fault.set(Some(fault));
        assert!(
            run_ready(queue(&client).push(vec![], || false)).is_err(),
            "{fault}"
        );
        assert_eq!(*server.batch_put.commits.borrow(), [3]);
        assert!(client.0.markers.borrow().is_empty());
        assert_eq!(client.0.cursor.get(), 32);
        let unconfirmed = (2..5)
            .filter_map(|n| {
                let state = client.0.tables.get(&id(n).to_string()).unwrap().state();
                if state.dirty.is_none() {
                    assert_eq!(state.base.revision, 1);
                    return None;
                }
                assert!(state.dirty.unwrap().upload_commit());
                Some(())
            })
            .count();
        assert_eq!(unconfirmed, if fault == "lost" { 3 } else { 1 }, "{fault}");
        use sync_trace::evidence::{
            Detail,
            push::{Push as Step, Reply as Status},
        };
        let snapshot = trace.snapshot();
        let mut pending = std::collections::HashSet::new();
        let mut accepted = 0;
        for (_, e) in crate::analysis::evidence(&snapshot) {
            match e.detail {
                Detail::Push(Step::Dispatch { batch: true }) => {
                    assert!(pending.insert(e.submission.unwrap()))
                }
                Detail::Push(Step::Response(reply)) => {
                    assert!(pending.remove(&e.submission.unwrap()));
                    if reply == Status::Accepted {
                        accepted += 1
                    } else if fault == "lost" {
                        assert_eq!(reply, Status::Unobserved)
                    } else {
                        assert_eq!(reply, Status::Invalid)
                    }
                }
                _ => {}
            }
        }
        assert_eq!(accepted, 3 - unconfirmed);
        assert!(pending.is_empty());
        // With the original base still current, only the unconfirmed
        // requests need to be replayed. No second body upload is needed.
        server.page(33, false);
        let retry = run_ready(queue(&client).push(vec![], || false)).unwrap();
        assert_eq!(retry.mutations_pushed, unconfirmed, "{fault}");
        assert_eq!(server.batch_put.queries.get(), 0);
        assert_eq!(*server.batch_put.requests.borrow(), [3]);
        assert_eq!(server.commits.borrow().len(), 3 + unconfirmed);
        assert_eq!(client.0.cursor.get(), 33);
        assert_eq!(client.budget().usage().reserved, 0.);
    }
}

#[test]
fn request_failure_and_late_replies_never_claim_member_decisions() {
    use sync_trace::evidence::{
        Detail,
        push::{Push as Step, Rejection, Reply as Status},
    };
    for (fault, expected) in [
        ("outer_quota", Status::NoMemberResult),
        ("late", Status::Ignored),
    ] {
        let server = Rc::default();
        let mut client = uploader(&server, 3);
        let trace = client.start_trace();
        server.batch_put.commit_fault.set(Some(fault));
        let result = run_ready(queue(&client).push(vec![], || false));
        if fault == "outer_quota" {
            assert!(matches!(
                result.unwrap().stop_reason,
                Some(crate::driver::StopReason::StorageQuotaExceeded)
            ));
        } else {
            assert!(result.is_err());
        }
        let mut errors = 0;
        let mut members = std::collections::HashSet::new();
        for (_, e) in crate::analysis::evidence(&trace.snapshot()) {
            match e.detail {
                Detail::Push(Step::Response(status)) => {
                    assert_eq!(status, expected);
                    assert!(members.insert(e.submission.unwrap()));
                }
                Detail::Push(Step::RequestFailure(Rejection::Quota)) => errors += 1,
                Detail::Push(Step::Rejected(_) | Step::Acknowledged(_)) => {
                    panic!("unconfirmed dispatch")
                }
                _ => {}
            }
        }
        assert_eq!(members.len(), 3);
        assert_eq!(errors, usize::from(fault == "outer_quota"));
        for n in 2..5 {
            assert!(
                client
                    .0
                    .tables
                    .get(&id(n).to_string())
                    .unwrap()
                    .state()
                    .dirty
                    .unwrap()
                    .upload_commit()
            );
        }
    }
}

#[test]
fn invalidation_before_commit_reply_keeps_the_upload_commit_identities() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.batch_put.commit_fault.set(Some("stall"));
    let queue = queue(&client);
    let mut work = Box::pin(queue.push(vec![], || false));
    wait_for_commits(&server, work.as_mut(), 3, 12);
    assert_eq!(*server.batch_put.commits.borrow(), [3]);
    client.stages().unwrap().invalidate();
    assert!(run_ready(work).is_err());
    for n in 2..5 {
        let state = client.0.tables.get(&id(n).to_string()).unwrap().state();
        assert!(state.dirty.as_ref().unwrap().upload_commit());
    }
    assert_eq!(client.0.cursor.get(), 32);
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn a_stalled_source_check_cannot_delay_verified_peers_or_publish_a_late_edit() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.batch_put.stall_check.set(true);
    let q = queue(&client);
    let mut work = Box::pin(q.push(vec![], || false));
    wait_for_commits(&server, work.as_mut(), 2, 12);
    assert_eq!(*server.batch_put.commits.borrow(), [2]);
    assert!(!server.commits.borrow().contains(&json!(id(4))));
    assert!(
        client
            .0
            .tables
            .get(&id(4).to_string())
            .unwrap()
            .state()
            .dirty
            .unwrap()
            .queued_block()
    );
    client.write_at("batch/4.md", &vec![55; 2048]);
    server.batch_put.stall_check.set(false);
    server.batch_put.checking.take().unwrap().wake();
    assert!(run_ready(work).is_err());
    assert!(server.cancelled.get());
    assert_eq!(server.commits.borrow().len(), 2);
    let saved = client.0.tables.get(&id(4).to_string()).unwrap().state();
    assert!(saved.dirty.unwrap().queued_block());
    assert_eq!(client.writer().files.borrow()["batch/4.md"], vec![55; 2048]);
    assert_eq!(client.0.cursor.get(), 32);
    assert_eq!(client.budget().usage().reserved, 0.);
}

#[test]
fn only_an_exact_stale_rejection_enters_conflict_recovery() {
    let server = Rc::default();
    let client = uploader(&server, 3);
    server.reject_once.set(Some("stale_revision"));
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 2);
    assert_eq!(result.stale_mutations.len(), 1);
    assert!(result.should_pull_after_push && result.has_more);
    assert_eq!(client.0.markers.borrow().len(), 1);
    assert_eq!(
        client.0.markers.borrow()[0].entry_id,
        result.stale_mutations[0].entry_id
    );
}

fn moved_notes(server: &Rc<Server>) -> Client {
    let client = uploader(server, 3);
    run_ready(queue(&client).push(vec![], || false)).unwrap();
    server.batch_put.commits.borrow_mut().clear();
    server.commits.borrow_mut().clear();
    client.0.cursor.set(32);
    client.change_entry(id(2), Some(("archive/a.md", b"")));
    client.change_entry(id(3), Some(("archive/b.md", &vec![3; 1024])));
    client.change_entry(id(4), None);
    client
}

#[test]
fn independent_moves_and_deletes_share_one_commit_and_keep_late_edits() {
    let server = Rc::default();
    let client = moved_notes(&server);
    server.save_on_commit.set(Some("archive/a.md"));
    let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
    assert_eq!((result.mutations_pushed, result.files_deleted), (3, 1));
    assert!(result.has_more);
    assert_eq!(*server.batch_put.commits.borrow(), [3]);
    assert_eq!(*server.batch_put.requests.borrow(), [3]);
    assert_eq!(server.puts.get(), 0);
    let state = client.state();
    assert_eq!(state.base.path.as_deref(), Some("archive/a.md"));
    assert!(state.dirty.unwrap().queued_block());
    assert_eq!(client.writer().files.borrow()["archive/a.md"], b"saved");
    assert!(
        client
            .0
            .tables
            .get(&id(4).to_string())
            .unwrap()
            .base_deleted
    );
    assert!(client.budget().is_idle());
}

#[test]
fn lost_or_ambiguous_metadata_receipts_preserve_exact_dispatches() {
    for fault in [
        "lost",
        "duplicate",
        "wrong_entry",
        "missing",
        "wrong_revision",
    ] {
        let server = Rc::default();
        let client = moved_notes(&server);
        server.batch_put.commit_fault.set(Some(fault));
        assert!(run_ready(queue(&client).push(vec![], || false)).is_err());
        assert_eq!(client.0.cursor.get(), 32);
        let mut unresolved = 0;
        for n in 2..5 {
            let row = client.0.tables.get(&id(n).to_string()).unwrap().state();
            if let Some(p) = row.dirty {
                assert!(!p.queued_block());
                assert_eq!(row.base.revision, 1);
                unresolved += 1;
            } else {
                assert_eq!(row.base.revision, 2);
            }
        }
        assert_eq!(unresolved, if fault == "lost" { 3 } else { 1 });
        let result = run_ready(queue(&client).push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, unresolved);
        assert_eq!(*server.batch_put.requests.borrow(), [3]);
        assert_eq!(server.commits.borrow().len(), 3 + unresolved);
        assert_eq!(client.0.cursor.get(), 33);
        assert!(client.budget().is_idle());
    }
}

#[test]
fn a_stalled_metadata_batch_holds_no_payload_and_cancellation_keeps_the_journals() {
    let server = Rc::default();
    let client = moved_notes(&server);
    server.batch_put.commit_fault.set(Some("stall"));
    let queue = queue(&client);
    let mut work = Box::pin(queue.push(vec![], || false));
    wait_for_commits(&server, work.as_mut(), 3, 12);
    assert_eq!(*server.batch_put.commits.borrow(), [3]);
    assert_eq!(queue.blocks.waiting_metadata(), 3);
    assert_eq!(client.budget().usage().reserved, 0.);
    client.stages().unwrap().invalidate();
    assert!(run_ready(work).is_err());
    assert_eq!(queue.blocks.waiting_metadata(), 0);
    assert_eq!(client.0.cursor.get(), 32);
    for n in 2..5 {
        let state = client.0.tables.get(&id(n).to_string()).unwrap().state();
        assert!(!state.dirty.unwrap().queued_block());
    }
}

fn moved_folder(server: &Rc<Server>, count: u32) -> Client {
    server.batch_put.limit.set(Some(100));
    let budget = ByteBudget::for_sync(
        sync_resources::memory::ResourceProfile::ObsidianDesktop,
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = uploader_with_budget(server, 0, budget);
    let notes = 10001..10001 + count;
    for n in notes.clone() {
        add_draft(&client, n, &format!("notes/{n}.md"), b"draft");
        run_ready(queue(&client).push(vec![], || false)).unwrap();
    }
    server.puts.set(0);
    server.batch_put.requests.borrow_mut().clear();
    server.batch_put.commits.borrow_mut().clear();
    server.commits.borrow_mut().clear();
    client.0.cursor.set(32);
    for n in notes {
        client.change_entry(id(n), Some((&format!("archive/{n}.md"), b"draft")));
    }
    client
}

#[test]
fn a_stalled_rename_does_not_hold_back_the_end_of_a_large_folder_move() {
    let server = Rc::default();
    let client = moved_folder(&server, 517);
    server.batch_put.commit_fault.set(Some("stall"));
    let queue = queue(&client);
    let mut push = Box::pin(queue.push(vec![], || false));
    wait_for_commits(&server, push.as_mut(), 517, 512);
    assert_eq!(server.puts.get(), 0);
    assert!(server.batch_put.requests.borrow().is_empty());
    assert!(server.batch_put.commits.borrow().iter().all(|&n| n <= 100));
    client.stages().unwrap().invalidate();
    assert!(run_ready(push).is_err());
    assert_eq!(queue.blocks.waiting_metadata(), 0);
    assert!(client.budget().is_idle());
}

#[test]
fn a_mixed_folder_does_not_wait_for_unrelated_uploads_to_send_the_last_rename() {
    let server = Rc::default();
    let client = moved_folder(&server, 211);
    // Block more range uploads than can open at once. Some are still
    // queued when the last independent rename is ready to send.
    client.0.upload_limit.set(u64::MAX);
    for n in 20001..=20200 {
        add_draft(&client, n, &format!("new/{n}.md"), b"new");
    }
    let busy = hold_http(&client);
    server.batch_put.commit_fault.set(Some("stall_two"));
    let queue = queue(&client);
    let mut push = Box::pin(queue.push(vec![], || false));
    wait_for_commits(&server, push.as_mut(), 211, 512);
    assert!(server.batch_put.commits.borrow().len() >= 3);
    assert_eq!(server.puts.get(), 0);
    assert!(server.batch_put.requests.borrow().is_empty());
    client.stages().unwrap().invalidate();
    drop(busy);
    assert!(run_ready(push).is_err());
    assert!(client.budget().is_idle());
}

#[test]
fn stale_note_drafts_are_isolated_and_ambiguous_store_writes_never_retry() {
    use crate::test_support::faults::Point;
    use futures_util::future::join;

    for failure in [
        None,
        Some(Point::BeforeEntryCommit),
        Some(Point::EntryStored),
    ] {
        let server = Rc::default();
        let client = uploader(&server, u32::from(failure.is_none()));
        let store = &client.0.tables;
        let earlier = store.get(&id(2).to_string());
        let queue = queue(&client);
        let attempt = |path: &str| {
            let cost = queue.blocks.attempt_cost(path, 4, true).unwrap();
            run_ready(queue.blocks.reserved(
                path,
                cost.bytes,
                Purpose::Note,
                stages::OperationKind::Upload {
                    length: 4,
                    interactive: false,
                },
            ))
            .unwrap()
        };
        let a = attempt("batch/2.md");
        let b = attempt("batch/3.md");
        let draft = |n| {
            run_ready(queue.blocks.new_draft(
                id(n),
                &format!("batch/{n}.md"),
                FileDigest::of(b"next"),
            ))
            .unwrap()
        };
        if let Some(point) = failure {
            store.faults.fail(point, 1);
        }
        let (first, second) = run_ready(join(a.write_block(draft(2)), b.write_block(draft(3))));
        let stored = |n| store.get(&id(n).to_string());
        if let Some(point) = failure {
            // The host can lose its reply on either side of the same atomic write.
            assert_eq!(first, Err(format!("injected failure at {point:?}")));
            assert_eq!(second, first);
            for n in [2, 3] {
                assert_eq!(stored(n).is_some(), point == Point::EntryStored);
            }
        } else {
            assert_eq!(first, Err("Block snapshot changed".into()));
            assert_eq!(second, Ok(()));
            assert_eq!(stored(2), earlier);
            assert!(stored(3).unwrap().has_pending());
        }
        drop((a, b));
        assert!(client.budget().is_idle());
    }
}

#[test]
fn stalled_range_uploads_leave_file_handles_for_the_vault() {
    let server = Rc::new(Server::default());
    server.batch_put.limit.set(Some(100));
    let budget = ByteBudget::for_sync(
        sync_resources::memory::ResourceProfile::Cli,
        Default::default(),
        str::to_owned,
    )
    .unwrap();
    let client = uploader_with_budget(&server, 0, budget);
    client.0.upload_limit.set(u64::MAX);
    for n in 10001..=10200 {
        add_draft(&client, n, &format!("notes/{n}.md"), b"draft");
    }
    let busy = hold_http(&client);
    let queue = queue(&client);
    let mut push = Box::pin(queue.push(vec![], || false));
    for _ in 0..256 {
        assert!(push.as_mut().now_or_never().is_none());
    }
    // The test host reads once per source open. With no HTTP replies,
    // every range reader would still be holding its original file handle.
    let opened = client.0.snapshot_reads.get();
    assert!((2..=128).contains(&opened), "{opened} open sources");
    assert!(server.commits.borrow().is_empty());
    drop(busy);
    assert_eq!(run_ready(push).unwrap().mutations_pushed, 200);
    assert!(client.budget().is_idle());
}

#[test]
fn a_save_in_the_direct_prefix_of_a_mixed_page_can_pass_a_stalled_upload() {
    use crate::driver::{Schedule, Work};
    use sync_resources::memory::{ResourceLimits, ResourceProfile};
    let server = Rc::new(Server::default());
    let budget = ByteBudget::for_sync(
        ResourceProfile::ObsidianMobile,
        ResourceLimits {
            bytes: 96 << 20,
            ..Default::default()
        },
        str::to_owned,
    )
    .unwrap();
    let client = uploader_with_budget(&server, 0, budget.clone());
    server.batch_put.limit.set(Some(100));
    // Two full local pages, then a small note before a larger attachment.
    let saved = id(10201);
    let path = "notes/10201.md";
    for n in 10001..=10202 {
        let (path, bytes) = if n == 10202 {
            ("large.png".into(), vec![2; 140 << 10])
        } else {
            (format!("notes/{n}.md"), b"draft".to_vec())
        };
        add_draft(&client, n, &path, &bytes);
    }
    let mut schedule = Schedule::default();
    schedule.start().unwrap();
    schedule.queue(Work::Push);
    schedule.begin_batch(schedule.status().generation).unwrap();
    let schedule = RefCell::new(schedule);
    let stages = client.stages().unwrap();
    // Hold transfers until the queue is filling from the next page.
    let busy = hold_http(&client);
    let observed = Cell::new(false);
    let report = |progress: crate::Progress| {
        if progress.total_entries == 110 && !observed.replace(true) {
            schedule.borrow_mut().saved(path);
        }
        Ok(())
    };
    let mut queue = queue(&client);
    queue.schedule = Some(&schedule);
    queue.report = &report;
    let mut push = Box::pin(queue.push(vec![], || false));
    for _ in 0..256 {
        assert!(push.as_mut().now_or_never().is_none());
        if observed.get() && !schedule.borrow().has_saves() {
            break;
        }
    }
    assert!(observed.get());
    server.batch_put.fault.set(Some("stall"));
    drop(busy);
    for _ in 0..256 {
        assert!(push.as_mut().now_or_never().is_none());
        if server.commits.borrow().contains(&json!(saved)) && server.late_body.borrow().is_some() {
            break;
        }
    }
    assert!(server.late_body.borrow().is_some());
    assert!(server.commits.borrow().contains(&json!(saved)));
    assert!(
        !client
            .0
            .tables
            .get(&saved.to_string())
            .unwrap()
            .has_pending()
    );
    stages.invalidate();
    assert!(run_ready(push).is_err());
    drop(server.late_body.take());
    let usage = budget.usage();
    assert_eq!((usage.reserved, usage.retained, usage.pending), (0., 0., 0));
    assert_eq!(stages.pipeline_usage(), Default::default());
}

#[test]
fn losing_the_store_result_does_not_disprove_a_commit() {
    use crate::test_support::faults::Point;
    use sync_trace::evidence::{
        Detail,
        push::{Journal, Push as Step},
    };
    let server = Rc::default();
    let mut client = uploader(&server, 1);
    let trace = client.start_trace();
    client.0.tables.faults.fail(Point::EntryStored, 1);
    assert!(run_ready(queue(&client).push(vec![], || false)).is_err());
    assert!(client.state().dirty.unwrap().upload_commit());
    assert!(server.commits.borrow().is_empty());
    let snapshot = trace.snapshot();
    assert!(
        crate::analysis::evidence(&snapshot)
            .any(|(_, e)| matches!(e.detail, Detail::Push(Step::Journal(Journal::Unknown))))
    );
    assert!(
        !crate::analysis::evidence(&snapshot)
            .any(|(_, e)| matches!(e.detail, Detail::Push(Step::Dispatch { .. })))
    );
}

#[test]
fn an_invalidated_owner_cannot_advance_after_the_store_commits() {
    use crate::test_support::faults::Point;
    let server = Rc::default();
    let client = uploader(&server, 1);
    let blocks = client.blocks();
    let old = client.state();
    let proposal = {
        let mut next: StateInput = old.clone().into();
        next.local.as_mut().unwrap().local_mtime = Some(27.);
        PushWrite::queued_edit(old, next)
    };
    let faults = &client.0.tables.faults;
    faults.pause(Point::EntryStored, 1);
    let mut step = Box::pin(blocks.advance(proposal));
    assert!(step.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::EntryStored);
    client.stages().unwrap().invalidate();
    faults.resume();
    assert!(run_ready(step).is_err());
    assert_eq!(client.state().local.unwrap().local_mtime, Some(27.));
    assert!(server.batch_put.requests.borrow().is_empty());
    assert!(server.commits.borrow().is_empty());
}

#[test]
fn a_late_recovery_fence_defers_even_a_worker_already_admitted() {
    let server = Rc::default();
    let client = uploader(&server, 2);
    let saved = client.state();
    let deferred = Cell::new(false);
    let report = |progress: crate::Progress| {
        if progress.total_entries == 2 && progress.completed_entries == 0 && !deferred.replace(true)
        {
            client
                .0
                .coordinator
                .deferred_recovery([id(2).to_string(), id(3).to_string()].into());
        }
        Ok(())
    };
    let mut q = queue(&client);
    q.report = &report;
    let result = run_ready(q.push(vec![], || false)).unwrap();
    assert!(deferred.get());
    assert_eq!(result.mutations_pushed, 0);
    assert!(server.batch_put.requests.borrow().is_empty());
    assert!(server.commits.borrow().is_empty());
    assert_eq!(client.state(), saved);
    client.0.coordinator.deferred_recovery(Default::default());
    assert_eq!(
        run_ready(q.push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        2
    );
}

#[test]
fn invalidation_during_an_atomic_group_commit_preserves_the_rows_but_fences_success() {
    use crate::test_support::faults::Point;
    let server = Rc::default();
    let client = uploader(&server, 2);
    let blocks = client.blocks();
    let writes = (2..4)
        .map(|n| {
            let old = client.0.tables.get(&id(n).to_string()).unwrap().state();
            {
                let mut next: StateInput = old.clone().into();
                next.local.as_mut().unwrap().local_mtime = Some(27.);
                PushWrite::queued_edit(old, next)
            }
            .0
        })
        .collect();
    let faults = &client.0.tables.faults;
    faults.pause(Point::EntryStored, 1);
    let mut step = Box::pin(blocks.write_set(writes));
    assert!(step.as_mut().now_or_never().is_none());
    faults.assert_paused(Point::EntryStored);
    client.stages().unwrap().invalidate();
    faults.resume();
    assert!(run_ready(step).is_err());
    for n in 2..4 {
        let state = client.0.tables.get(&id(n).to_string()).unwrap().state();
        assert_eq!(state.local.unwrap().local_mtime, Some(27.));
    }
}
