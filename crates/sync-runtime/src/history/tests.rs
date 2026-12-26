mod encrypted;
use super::*;
use futures_util::FutureExt;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use sync_protocol::realtime::V2Request;

fn scope() -> History<String> {
    History::new(crate::driver::Scheduler::default().watch_store(), |s| {
        s.into()
    })
}
fn entry(id: &str) -> Entry {
    Entry {
        entry_id: id.into(),
        revision: 3,
    }
}
fn version() -> Version {
    Version {
        content_ref: None,
        root_cipher_bytes: None,
        version_id: "v".into(),
        source_revision: 2,
        op: Operation::Upsert,
        blob_id: Some("blob".into()),
        encrypted_metadata: "sealed".into(),
        reason: "manual".into(),
        captured_at: 10.,
    }
}
fn confirmation(id: &str) -> Confirmation {
    Confirmation {
        entry_id: id.into(),
        restored_from_version_id: "v".into(),
        restored_from_revision: 2,
        revision: 4,
    }
}
fn cursor(id: &str) -> Cursor {
    Cursor {
        captured_at: 10.,
        version_id: id.into(),
    }
}
fn history(id: &str, next: Option<Cursor>) -> Page {
    Page {
        entry_id: id.into(),
        versions: vec![],
        has_more: next.is_some(),
        next_before: next,
    }
}

#[derive(Default)]
struct Host {
    lookup: crate::test_support::Gate,
    reply: crate::test_support::Gate,
    reject: Cell<bool>,
    cursors: RefCell<Vec<Option<String>>>,
    submitted: RefCell<Vec<serde_json::Value>>,
    pages: RefCell<VecDeque<Page>>,
    single: RefCell<Option<Confirmation>>,
    replies: RefCell<Option<Vec<Reply>>>,
    pulls: Cell<usize>,
    recoveries: Cell<usize>,
    isolated: Cell<bool>,
    fail_pull: Cell<bool>,
    submissions: Cell<usize>,
}
impl Errors for Host {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
}
impl Transport for Host {
    fn protocol(&self) -> std::result::Result<sync_protocol::realtime::SyncProtocol, String> {
        Ok(sync_protocol::realtime::SyncProtocol::V2)
    }
    type Value = serde_json::Value;
    fn decode<T: serde::de::DeserializeOwned>(value: Self::Value) -> Result<T, String> {
        serde_json::from_value(value).map_err(|e| e.to_string())
    }
    async fn request(
        &self,
        kind: Request,
        payload: &(impl Serialize + ?Sized),
    ) -> Result<Self::Value, String> {
        use serde_json::json;
        let row = json!(payload);
        let reply = match kind {
            Request::Versions => {
                assert_eq!(row["limit"], 25);
                let id = row["entryId"].as_str().unwrap();
                self.cursors
                    .borrow_mut()
                    .push(row["before"]["versionId"].as_str().map(str::to_owned));
                json!(self.pages.borrow_mut().pop_front().unwrap_or_else(|| Page {
                    versions: vec![version()],
                    ..history(id, None)
                }))
            }
            Request::V2(V2Request::Restore) => {
                self.submissions.set(self.submissions.get() + 1);
                json!(self.single.take())
            }
            Request::V2(V2Request::RestoreMany) => {
                let rows = row.as_array().unwrap();
                assert!(!rows.is_empty());
                self.submitted.borrow_mut().extend_from_slice(rows);
                self.submissions.set(self.submissions.get() + 1);
                json!({"results":self.replies.take()})
            }
            Request::Deleted => {
                assert_eq!(row["before"]["entryId"], "previous");
                assert_eq!(row["limit"], 1);
                json!({"entries":[{"entryId":"a","revision":3,"deletedAt":10,"encryptedMetadata":"sealed"}],"hasMore":true,"nextBefore":{"deletedAt":10,"entryId":"a"}})
            }
            Request::Purge => {
                assert_eq!(row[0]["revision"], 3);
                json!({"results":[{"status":"accepted","entryId":"a"}]})
            }
            _ => panic!("unexpected request {kind:?}"),
        };
        self.reply.wait().await;
        if self.reject.get()
            && matches!(
                kind,
                Request::V2(V2Request::Restore | V2Request::RestoreMany)
            )
        {
            return Err("transport failed".into());
        }
        Ok(reply)
    }
}
impl Prepare for Host {
    async fn dirty(&self, id: &str) -> Result<bool, String> {
        Ok(id == "dirty")
    }
    async fn reseal(
        &self,
        cipher: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, String> {
        assert_eq!(cipher, "sealed");
        assert_eq!(source.revision, 2);
        assert_eq!(target.revision, 4);
        assert_eq!(source.entry_id, target.entry_id);
        assert_eq!(source.blob_id, target.blob_id);
        assert_eq!(source.op, target.op);
        Ok("rebound".into())
    }
}
impl Recovery for Host {
    async fn pull(&self) -> Result<(), String> {
        self.pulls.set(self.pulls.get() + 1);
        if self.fail_pull.get() {
            return Err("pull failed".into());
        }
        Ok(())
    }
    fn sync_active(&self) -> bool {
        !self.isolated.get()
    }
    fn schedule_pull(&self) {
        self.recoveries.set(self.recoveries.get() + 1);
    }
    fn recovery_error(message: &str, error: String) -> String {
        format!("{message} {error}")
    }
    fn message(error: String) -> String {
        error
    }
}

#[test]
fn legacy_history_keeps_the_blob_route_when_the_server_projects_a_whole_root() {
    let host = Host::default();
    let root = "00000000-0000-4000-8000-000000000003";
    let projected = Version {
        blob_id: Some(root.into()),
        content_ref: Some(sync_content::ContentRef::WholeV2(root.parse().unwrap())),
        root_cipher_bytes: Some(120),
        ..version()
    };
    host.pages.borrow_mut().push_back(Page {
        versions: vec![projected],
        ..history("a", None)
    });
    let found = scope()
        .latest(&host, "a")
        .now_or_never()
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(found.content_blob(), Some(root));
    assert_eq!(found.root_cipher_bytes, Some(120));
    assert!(found.content_ref.is_none());
}

#[test]
fn rejects_wrong_entry_and_nonadvancing_cursor() {
    let host = Host::default();
    for bad in [
        history("b", None),
        history("a", Some(cursor("x"))),
        history("a", Some(cursor("z"))),
    ] {
        host.pages
            .borrow_mut()
            .extend([history("a", Some(cursor("x"))), bad]);
        assert!(scope().latest(&host, "a").now_or_never().unwrap().is_err());
    }
}

#[test]
fn rejects_dirty_and_unsafe_target_revisions_before_resealing() {
    let host = Host::default();
    for target in [
        entry("dirty"),
        Entry {
            revision: 9_007_199_254_740_991,
            ..entry("a")
        },
    ] {
        assert!(
            scope()
                .prepare_active(&host, target, version())
                .now_or_never()
                .unwrap()
                .is_err()
        );
    }
    assert_eq!(host.submissions.get(), 0);
}

#[test]
fn ambiguous_single_confirmation_recovers_once_without_resubmitting() {
    for reply in [
        None,
        Some(confirmation("b")),
        Some(Confirmation {
            revision: 5,
            ..confirmation("a")
        }),
        Some(Confirmation {
            restored_from_revision: 1,
            ..confirmation("a")
        }),
        Some(Confirmation {
            restored_from_version_id: "other".into(),
            ..confirmation("a")
        }),
    ] {
        let host = Host::default();
        host.single.replace(reply);
        let prepared = scope()
            .prepare_active(&host, entry("a"), version())
            .now_or_never()
            .unwrap()
            .unwrap();
        assert!(
            scope()
                .restore_active(&host, prepared)
                .now_or_never()
                .unwrap()
                .is_err()
        );
        assert_eq!(
            (
                host.submissions.get(),
                host.recoveries.get(),
                host.pulls.get()
            ),
            (1, 1, 0)
        );
    }
}

#[test]
fn rejected_restore_transport_never_resubmits_or_starts_a_recovery_pull() {
    let host = Host::default();
    host.reject.set(true);
    let result = scope()
        .restore_deleted(&host, &host, vec![entry("a")])
        .now_or_never()
        .unwrap();
    assert_eq!(result.err().as_deref(), Some("transport failed"));
    assert_eq!(host.submissions.get(), 1);
    assert_eq!(host.recoveries.get(), 0);
    assert_eq!(host.pulls.get(), 0);
}

#[test]
fn partial_batch_pulls_once_and_keeps_local_and_remote_failures() {
    let host = Host::default();
    host.replies.replace(Some(vec![
        Reply::Accepted(confirmation("a")),
        Reply::Rejected {
            entry_id: "b".into(),
            version_id: "v".into(),
            message: "conflict".into(),
        },
    ]));
    let result = scope()
        .restore_deleted(&host, &host, vec![entry("dirty"), entry("a"), entry("b")])
        .now_or_never()
        .unwrap()
        .unwrap();
    let submitted = host.submitted.borrow();
    assert_eq!(submitted.len(), 2);
    for (row, id) in submitted.iter().zip(["a", "b"]) {
        assert_eq!(row["entryId"], id);
        assert_eq!(row["baseRevision"], 3);
        assert_eq!(row["blobId"], "blob");
    }
    assert_eq!(
        serde_json::to_value(result).unwrap(),
        serde_json::json!({"restored":1,"failures":[{"entryId":"dirty","message":"Sync local changes before restoring this deleted file."},{"entryId":"b","message":"conflict"}]})
    );
    assert_eq!(
        (
            host.submissions.get(),
            host.recoveries.get(),
            host.pulls.get()
        ),
        (1, 0, 1)
    );
}

#[test]
fn missing_or_reordered_batch_replies_trigger_recovery() {
    for replies in [
        None,
        Some(vec![]),
        Some(vec![
            Reply::Accepted(confirmation("b")),
            Reply::Accepted(confirmation("a")),
        ]),
    ] {
        let host = Host::default();
        host.replies.replace(replies);
        assert!(
            scope()
                .restore_deleted(&host, &host, vec![entry("a"), entry("b")])
                .now_or_never()
                .unwrap()
                .is_err()
        );
        assert_eq!(
            (
                host.submissions.get(),
                host.recoveries.get(),
                host.pulls.get()
            ),
            (1, 1, 0)
        );
    }
}

#[test]
fn purge_requires_one_matching_reply_per_entry_in_order() {
    let entries = [entry("a"), entry("b")];
    let accepted = |id: &str| PurgeReply::Accepted {
        entry_id: id.into(),
    };
    for replies in [vec![], vec![accepted("other")]] {
        assert_eq!(
            purged(&entries[..1], Some(replies)).err(),
            Some("Purge results do not match the submitted entries.")
        );
    }
    assert!(purged(&entries, None).is_err());
    assert!(purged(&entries, Some(vec![])).is_err());
    assert!(purged(&entries, Some(vec![accepted("a")])).is_err());
    assert!(purged(&entries, Some(vec![accepted("b"), accepted("a")])).is_err());
    assert_eq!(
        purged(&entries, Some(vec![accepted("a"), accepted("b")]))
            .unwrap()
            .purged,
        2
    );
}

#[test]
fn preview_sniffs_only_supported_headers() {
    for (header, mime) in [
        (b"\x89PNG\r\n\x1a\n".as_slice(), "image/png"),
        (b"\xff\xd8\xff", "image/jpeg"),
        (b"GIF87a", "image/gif"),
        (b"GIF89a", "image/gif"),
        (b"RIFF1234WEBP", "image/webp"),
        (b"1234ftypavif", "image/avif"),
    ] {
        assert_eq!(image_type(header), Some(mime));
        assert_eq!(image_type(&header[..header.len() - 1]), None);
    }
}

impl Local for Host {
    async fn entry(&self, path: &str) -> Result<Option<Active>, String> {
        self.lookup.wait().await;
        Ok((path != "missing").then(|| Active {
            entry_id: path.to_owned(),
            revision: if path == "local" { 0 } else { 3 },
            deleted: path == "deleted",
        }))
    }
}

#[derive(Default)]
struct TestSessions {
    opened: Cell<usize>,
}

impl Sessions for TestSessions {
    type Error = String;
    type Session = Host;

    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Host) -> Result<T, String>,
    ) -> Result<T, String> {
        self.opened.set(self.opened.get() + 1);
        let session = Host::default();
        session.single.replace(Some(confirmation("a")));
        work(session).await
    }
}

#[test]
fn lists_only_synced_entries_and_reports_local_changes() {
    let local = Host::default();
    let sessions = TestSessions::default();
    let list = |path: &str| {
        scope()
            .list_versions(&local, &sessions, path.into(), None, 25)
            .now_or_never()
            .unwrap()
            .unwrap()
    };
    for path in ["missing", "local", "deleted"] {
        assert!(list(path).is_none());
    }
    assert_eq!(sessions.opened.get(), 0);
    let page = serde_json::to_value(list("dirty").unwrap()).unwrap();
    assert_eq!(page["path"], "dirty");
    assert_eq!(page["dirty"], true);
    assert_eq!(page["versions"][0]["versionId"], "v");
    assert_eq!(sessions.opened.get(), 1);
}

#[test]
fn validates_active_restores_before_opening_a_session() {
    let local = Host::default();
    let sessions = TestSessions::default();
    let restore = |path: &str| {
        scope()
            .restore_listed(&local, &sessions, path, version())
            .now_or_never()
            .unwrap()
    };
    for path in ["missing", "deleted", "dirty"] {
        assert!(restore(path).is_err());
    }
    assert_eq!(sessions.opened.get(), 0);
    restore("a").unwrap();
    assert_eq!(sessions.opened.get(), 1);
}

#[test]
fn ambiguous_isolated_restore_pulls_before_close_and_never_resubmits() {
    for fail in [false, true] {
        let host = Host::default();
        host.isolated.set(true);
        host.fail_pull.set(fail);
        let prepared = scope()
            .prepare_active(&host, entry("a"), version())
            .now_or_never()
            .unwrap()
            .unwrap();
        let error = scope()
            .restore_active(&host, prepared)
            .now_or_never()
            .unwrap()
            .unwrap_err();
        assert!(error.contains("Restore confirmation"));
        assert_eq!(error.contains("pull failed"), fail);
        assert_eq!(
            (
                host.submissions.get(),
                host.pulls.get(),
                host.recoveries.get()
            ),
            (1, 1, 0)
        );
    }
}

impl Reader for Host {
    type Error = String;
    async fn decrypt(&self, cipher: &str, context: Context<'_>) -> Result<Metadata, String> {
        assert_eq!(cipher, "sealed");
        assert_eq!(context.entry_id, "a");
        assert_eq!(context.revision, 3);
        assert_eq!(context.op, Operation::Delete);
        assert!(context.blob_id.is_none());
        Ok(Metadata {
            path: "note.md".into(),
            hash: None,
        })
    }
}

#[test]
fn deleted_page_preserves_cursor_and_only_returns_decrypted_fields() {
    let sessions = TestSessions::default();
    let before = DeletedCursor {
        deleted_at: 11.,
        entry_id: "previous".into(),
    };
    let page = scope()
        .list_deleted(&Host::default(), &sessions, Some(before), 1)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(page).unwrap(),
        serde_json::json!({
            "entries":[{"entryId":"a","revision":3,"deletedAt":10.0,"path":"note.md"}],
            "hasMore":true,"nextBefore":{"deletedAt":10.0,"entryId":"a"}
        })
    );
    assert_eq!(sessions.opened.get(), 1);
}

#[test]
fn purge_checks_the_reply_in_the_history_session() {
    let sessions = TestSessions::default();
    let purge = |id| {
        scope()
            .purge_entries(&sessions, vec![entry(id)])
            .now_or_never()
            .unwrap()
    };
    assert_eq!(purge("a").unwrap().purged, 1);
    assert!(purge("b").is_err());
    assert_eq!(sessions.opened.get(), 2);
}

#[test]
fn replacement_between_pages_stops_before_the_next_request_or_restore() {
    let ops = crate::session::SessionState::default();
    let history_scope = History::new(ops.scheduler.watch_store(), Host::invalid);
    let host = Host::default();
    host.pages
        .borrow_mut()
        .push_back(history("a", Some(cursor("next"))));
    host.reply.close();
    let mut work = Box::pin(history_scope.restore_deleted(&host, &host, vec![entry("a")]));
    assert!(work.as_mut().now_or_never().is_none());
    ops.change_store();
    host.reply.open();
    assert_eq!(
        work.now_or_never().unwrap().err().as_deref(),
        Some(crate::driver::SESSION_STORE_CHANGED)
    );
    assert_eq!(host.cursors.borrow().len(), 1);
    assert_eq!(host.submissions.get(), 0);
    assert_eq!(host.pulls.get(), 0);
}

#[test]
fn late_ambiguous_replies_never_start_recovery_and_transport_errors_keep_priority() {
    for isolated in [false, true] {
        for rejected in [false, true] {
            let ops = crate::session::SessionState::default();
            let history = History::new(ops.scheduler.watch_store(), Host::invalid);
            let host = Host::default();
            host.isolated.set(isolated);
            host.reject.set(rejected);
            let prepared = scope()
                .prepare_active(&host, entry("a"), version())
                .now_or_never()
                .unwrap()
                .unwrap();
            host.reply.close();
            let mut work = Box::pin(history.restore_active(&host, prepared));
            assert!(work.as_mut().now_or_never().is_none());
            ops.change_store();
            host.reply.open();
            let expected = if rejected {
                "transport failed"
            } else {
                crate::driver::SESSION_STORE_CHANGED
            };
            assert_eq!(work.now_or_never().unwrap().unwrap_err(), expected);
            assert_eq!(
                (
                    host.submissions.get(),
                    host.pulls.get(),
                    host.recoveries.get()
                ),
                (1, 0, 0)
            );
        }
    }
}

#[test]
fn stale_trash_actions_do_not_open_a_session() {
    let ops = crate::session::SessionState::default();
    let stale = History::new(ops.scheduler.watch_store(), Host::invalid);
    let sessions = TestSessions::default();
    ops.change_store();
    let purge = stale
        .purge_entries(&sessions, vec![entry("a")])
        .now_or_never()
        .unwrap();
    assert_eq!(
        purge.err().as_deref(),
        Some(crate::driver::SESSION_STORE_CHANGED)
    );
    let listing = stale
        .list_deleted(&Host::default(), &sessions, None, 1)
        .now_or_never()
        .unwrap();
    assert_eq!(
        listing.err().as_deref(),
        Some(crate::driver::SESSION_STORE_CHANGED)
    );
    assert_eq!(sessions.opened.get(), 0);
}

#[test]
fn disposal_during_entry_lookup_rejects_history_before_opening_a_session() {
    use crate::session::FileHost;
    let (device, _) = crate::test_support::sync::pair();
    let sessions = &device;
    let ops = sessions.session_state();
    let history = History::new(ops.scheduler.watch_store(), Host::invalid);
    let local = Host::default();
    local.lookup.close();
    let mut lookup = Box::pin(history.list_versions(&local, &sessions, "a".into(), None, 1));
    assert!(lookup.as_mut().now_or_never().is_none());
    ops.scheduler
        .shutdown(|| async { Ok::<_, String>(()) }, async || Ok(()))
        .now_or_never()
        .unwrap()
        .unwrap();
    local.lookup.open();
    assert!(
        lookup
            .now_or_never()
            .unwrap()
            .err()
            .unwrap()
            .contains("disposed")
    );
}
