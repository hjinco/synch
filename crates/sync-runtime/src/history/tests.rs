mod encrypted;
use super::*;
use futures_util::FutureExt;
use std::cell::{Cell, RefCell};
use std::collections::VecDeque;

fn entry(id: &str) -> Entry {
    Entry {
        entry_id: id.into(),
        revision: 3,
    }
}
fn version() -> Version {
    Version {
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
    cursors: RefCell<Vec<Option<String>>>,
    submitted: RefCell<Vec<serde_json::Value>>,
    pages: RefCell<VecDeque<Page>>,
    single: RefCell<Option<Confirmation>>,
    replies: RefCell<Option<Vec<Reply>>>,
    pulls: Cell<usize>,
    recoveries: Cell<usize>,
    submissions: Cell<usize>,
}
impl Errors for Host {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
}
impl Versions for Host {
    async fn list(&self, id: &str, before: Option<&Cursor>, limit: u32) -> Result<Page, String> {
        assert_eq!(limit, 25);
        self.cursors
            .borrow_mut()
            .push(before.map(|c| c.version_id.clone()));
        Ok(self.pages.borrow_mut().pop_front().unwrap_or_else(|| Page {
            versions: vec![version()],
            ..history(id, None)
        }))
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
impl Restore for Host {
    async fn one(&self, _: &Payload) -> Result<Option<Confirmation>, String> {
        self.submissions.set(self.submissions.get() + 1);
        Ok(self.single.take())
    }
    async fn batch(&self, payloads: Vec<&Payload>) -> Result<Option<Vec<Reply>>, String> {
        assert!(!payloads.is_empty());
        self.submitted.borrow_mut().extend(
            payloads
                .into_iter()
                .map(|p| serde_json::to_value(p).unwrap()),
        );
        self.submissions.set(self.submissions.get() + 1);
        Ok(self.replies.take())
    }
    async fn pull(&self) -> Result<(), String> {
        self.pulls.set(self.pulls.get() + 1);
        Ok(())
    }
    async fn recover(&self) -> Result<(), String> {
        self.recoveries.set(self.recoveries.get() + 1);
        Ok(())
    }
    fn recovery_error(message: &str, error: String) -> String {
        format!("{message} {error}")
    }
    fn message(error: String) -> String {
        error
    }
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
        assert!(latest(&host, "a").now_or_never().unwrap().is_err());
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
            prepare_active(&host, target, version())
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
        let prepared = prepare_active(&host, entry("a"), version())
            .now_or_never()
            .unwrap()
            .unwrap();
        assert!(
            restore_active(&host, prepared)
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
    let result = restore_deleted(&host, &host, vec![entry("dirty"), entry("a"), entry("b")])
        .now_or_never()
        .unwrap()
        .unwrap();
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
            restore_deleted(&host, &host, vec![entry("a"), entry("b")])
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
        list_versions(&local, &sessions, path.into(), None, 25)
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
        restore_version(&local, &sessions, path, version())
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
