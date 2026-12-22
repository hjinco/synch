use super::*;
mod attempts;
mod conversion;
mod deferred;
mod keys;
mod legacy;
mod pipeline;
mod restore;
mod selection;
mod stale;
mod upgrade;
use crate::{
    mutation::{self, Edit, EditIntent},
    scheduler::StopReason,
};

impl queue::Queue<'_, Client, Memory, Client> {
    pub(super) async fn pull(&self, ids: Option<Vec<String>>) -> Result<(), String> {
        self.pull_with_scan(ids, async || scan::rescan(self.store).await)
            .await
    }

    pub(super) async fn push(
        &self,
        priority: Vec<String>,
        should_yield: impl Fn() -> bool,
    ) -> Result<crate::scheduler::PushResult, String> {
        self.push_with_scan(priority, should_yield, async || {
            scan::rescan(self.store).await
        })
        .await
    }
}

impl SessionStore for Client {
    async fn has_write_journals(&self) -> Result<bool, String> {
        Ok(false)
    }
    type Error = String;
    fn missing() -> String {
        "store missing".into()
    }
    fn changed() -> String {
        "store changed".into()
    }
    fn tables(&self) -> &impl Tables<Error: Into<String>> {
        &self.0.tables
    }
    fn deferred(&self) -> bool {
        self.0.deferred.get()
    }
    async fn cursor(&self) -> Result<u64, String> {
        Ok(self.0.cursor.get())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), String> {
        assert!(cursor > self.0.cursor.get());
        self.0.cursor.set(cursor);
        Ok(())
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>, String> {
        let markers = self.0.markers.borrow();
        Ok(ids
            .iter()
            .map(|id| self.0.marked.get() || markers.iter().any(|m| m.entry_id == *id))
            .collect())
    }
}

struct Local<'a>(&'a Client);
impl mutation::Writer for Local<'_> {
    type Error = String;
    fn invalid(s: &str) -> String {
        s.into()
    }
    fn uuid(&self) -> Result<String, String> {
        Ok(self.0.uuid()?.to_string())
    }
    fn now(&self) -> f64 {
        self.0.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        ctx: mutation::Context<'_>,
    ) -> Result<String, String> {
        self.0
            .cipher()
            .encrypt_metadata(
                &mutation::Metadata {
                    path: path.into(),
                    hash: hash.map(str::to_string),
                },
                &ctx,
            )
            .await
            .map_err(|e| e.into_host(str::to_string))
    }
    async fn seal_draft(&self, revision: Revision, metadata: &Metadata) -> Result<String, String> {
        self.0
            .cipher()
            .v3(id(1), KeyVersion::MIN)
            .seal_revision(revision, metadata)
            .await
            .map_err(|e| e.into_host(str::to_string))
    }
}

impl Client {
    pub(super) fn queue(&self) -> queue::Queue<'_, Self, Memory, Self> {
        queue::Queue {
            read_only: false,
            schedule: None,
            events: &self.0.events,
            blocks: self.blocks(),
            store: self,
            selection: self.0.selection.begin(None),
            check: &|| Ok(()),
            report: &|_| Ok(()),
        }
    }
    fn edit(&self, bytes: &[u8]) {
        self.edit_at(id(2), PATH, bytes);
    }
    fn edit_at(&self, entry: Id, path: &str, bytes: &[u8]) {
        self.write_at(path, bytes);
        let key = entry.to_string();
        let old = self.0.tables.get(&key);
        let previous = old.as_ref().and_then(|r| r.local());
        let base = old.as_ref().and_then(|r| r.remote()).map(Row::from);
        let hash = digest(&FileDigest::of(bytes).sha256);
        let update = block_on(
            EditIntent {
                entry_id: &key,
                remote_path: path,
                base: base.as_ref(),
                edit: Edit::Upsert {
                    local_path: path,
                    hash: &hash,
                    previous: previous.as_ref(),
                    stat: Some(sync_vault_store::Stat {
                        size: bytes.len() as f64,
                        mtime: 34.,
                    }),
                },
            }
            .prepare(&Local(self), None),
        )
        .unwrap()
        .into();
        assert!(
            block_on(store::run(
                &self.0.tables,
                crate::mutation::reconcile([update])
            ))
            .unwrap()
        );
    }
    pub(crate) fn scheduled_reader() -> Self {
        let server = Rc::default();
        let a = Self::new(&server);
        a.push(0, b"from scheduler").unwrap();
        server.page(33, true);
        Self::new(&server)
    }
    pub(crate) fn received(&self) -> Vec<u8> {
        self.writer().files.borrow()[PATH].clone()
    }
}

// Drain ordinary sync requests, then verify the published contents using a
// client with no local files, cached blocks or knowledge of pending edits.
pub(super) fn verify_publication(client: &Client, expected: Option<(&str, &[u8])>) {
    let server = &client.0.server;
    let more = || {
        block_on(client.queue().push(vec![], || false))
            .unwrap()
            .has_more
    };
    assert!((0..8).any(|_| !more()), "edits did not settle");
    let committed = server.commits.borrow().len();
    assert!(!more());
    assert_eq!(server.commits.borrow().len(), committed);
    let fresh = Client::new(server);
    // Start a separate listing for the new reader, independent of any
    // unused lookup responses from the previous session.
    server.pages.borrow_mut().clear();
    server.page(100, true);
    block_on(fresh.queue().pull(None)).unwrap();
    for replica in [client, &fresh] {
        let files = replica.writer().files.borrow();
        assert_eq!(files.len(), usize::from(expected.is_some()));
        if let Some((path, bytes)) = expected {
            assert_eq!(files[path], bytes);
        }
    }
}

impl Server {
    pub(super) fn page(&self, target: u64, include: bool) {
        let entries = if include {
            let mut v = if self.commit.borrow()["contentRef"].is_null() {
                let mut v = self.commit.borrow().clone();
                v["deleted"] = json!(true);
                v["updatedAt"] = json!(910);
                v["revision"] = json!(v["baseRevision"].as_u64().unwrap() + 1);
                v
            } else {
                serde_json::to_value(self.remote()).unwrap()
            };
            v["updatedSeq"] = json!(target);
            vec![v]
        } else {
            vec![]
        };
        self.pages.borrow_mut().push_back(
            json!({"targetCursor":target,"hasMore":false,"nextAfter":null,"entries":entries}),
        );
    }
}

#[test]
fn offline_create_then_edit_across_root_kinds_and_restart() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.edit(b"offline");
    let legacy = a.state().dirty.unwrap();
    assert!(legacy.v3.is_none());
    a.0.cursor.set(32);
    server.page(32, false);
    let result = block_on(a.queue().push(vec![id(2).to_string(); 2], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(a.0.cursor.get(), 33);
    assert!(!result.should_pull_after_push);
    assert_eq!(server.requests.borrow()[0]["entryIds"], json!([id(2)]));
    assert_ne!(server.commit.borrow()["mutationId"], legacy.mutation_id);
    assert!(a.state().editable_v3(crate::VAULT_KEY_VERSION));
    let reader = Client::new(&server);
    reader.writer().compare_bytes.set(true);
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"offline");
    assert_eq!(reader.0.cursor.get(), 33);
    // Keep the replacement valid UTF-8 for the buffered plugin writer.
    let large: Vec<u8> = manifests::sample()
        .into_iter()
        .cycle()
        .take(8 << 20)
        .map(|b| b' ' + b % 95)
        .collect();
    a.edit(&large);
    let pending = a.state().dirty.unwrap();
    assert!(pending.queued_block());
    let resumed = Client::new(&server);
    a.0.tables.reopen_into(&resumed.0.tables);
    resumed.0.next.set(400);
    resumed.write(&large);
    let result = block_on(resumed.queue().push(vec![], || false)).unwrap();
    assert!(result.should_pull_after_push);
    assert_eq!(resumed.0.cursor.get(), 0);
    assert_ne!(server.commit.borrow()["mutationId"], pending.mutation_id);
    assert_eq!(server.commit.borrow()["entryId"], json!(id(2)));
    assert_eq!(server.commit.borrow()["baseRevision"], 1);
    assert_eq!(server.commit.borrow()["contentRef"]["rootKind"], "manifest");
    server.page(34, true);
    block_on(reader.queue().pull(Some(vec![id(2).to_string()]))).unwrap();
    assert_eq!(reader.received(), large);
    assert_eq!(reader.0.cursor.get(), 33);
    server.page(34, true);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 34);
    assert_eq!(reader.state().base, resumed.state().base);
}

#[test]
fn deferred_or_interrupted_work_stays_pending_and_ambiguous_v2_never_sends() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.edit(b"my note");
    let before = a.state();
    a.0.marked.set(true);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 0);
    a.0.marked.set(false);
    assert!(block_on(a.queue().push(vec![], || true)).unwrap().has_more);
    assert!(server.requests.borrow().is_empty());
    Client::new(&server).push(0, b"someone else").unwrap();
    server.page(33, true);
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
    assert_eq!(server.puts.get(), 1);
    assert_eq!(a.state(), before);
    assert_eq!(a.received(), b"my note");
}

#[test]
fn queued_rejection_preserves_journal_and_reports_quota_or_stale() {
    for code in ["quota_exceeded", "stale_revision"] {
        let server = Rc::default();
        let a = Client::new(&server);
        a.edit(b"note");
        server.page(0, false);
        server.reject_once.set(Some(code));
        let result = block_on(a.queue().push(vec![], || false)).unwrap();
        assert!(
            a.state()
                .dirty
                .is_some_and(|p| p.v3.is_some() && p.queued_block() == (code == "stale_revision"))
        );
        assert_eq!(a.0.cursor.get(), 0);
        assert_eq!(result.mutations_pushed, 0);
        if code == "stale_revision" {
            assert_eq!(result.stale_mutations[0].entry_id, id(2).to_string());
            assert!(result.should_pull_after_push);
        } else {
            assert_eq!(result.stop_reason, Some(StopReason::StorageQuotaExceeded));
        }
    }
}

#[test]
fn interrupted_upload_restarts_from_the_v3_journal() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.edit(b"retry");
    server.page(0, false);
    server.lose_put.set(true);
    assert!(block_on(a.queue().push(vec![], || false)).is_err());
    assert!(!a.state().editable_v3(crate::VAULT_KEY_VERSION));
    let b = Client::new(&server);
    a.0.tables.reopen_into(&b.0.tables);
    b.write(b"retry");
    let result = block_on(b.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(server.puts.get(), 1);
    assert_eq!(server.requests.borrow().len(), 1);
    assert!(b.state().dirty.is_none());
}

#[test]
fn invalid_snapshot_or_changed_attachment_cannot_advance_the_cursor() {
    for field in [
        "targetCursor",
        "updatedSeq",
        "nextAfter",
        "attachment",
        "entryIds",
        "cipher",
    ] {
        let b = Client::scheduled_reader();
        b.0.cursor.set(32);
        let mut pages = b.0.server.pages.borrow_mut();
        let page = pages.front_mut().unwrap();
        let mut ids = None;
        match field {
            "targetCursor" => page[field] = json!(31),
            "updatedSeq" => page["entries"][0][field] = json!(34),
            "nextAfter" => page[field] = json!({"entryId":id(2),"updatedSeq":33}),
            "entryIds" => ids = Some(vec![id(3).to_string()]),
            "cipher" => b.0.server.body.borrow_mut()[2] ^= 1,
            _ => {}
        }
        drop(pages);
        let mut q = b.queue();
        let check = || {
            if field == "attachment" && !b.0.server.requests.borrow().is_empty() {
                Err("detached".into())
            } else {
                Ok(())
            }
        };
        q.check = &check;
        assert!(block_on(q.pull(ids)).is_err(), "{field}");
        assert_eq!(b.0.cursor.get(), 32);
        assert!(b.writer().files.borrow().is_empty());
    }
}

#[test]
fn failed_binary_replacement_preserves_original_and_cursor() {
    let server = Rc::default();
    let sender = Client::new(&server);
    sender.push(0, b"kept").unwrap();
    let reader = Client::new(&server);
    reader.writer().compare_bytes.set(true);
    server.page(33, true);
    block_on(reader.queue().pull(None)).unwrap();
    sender.push(1, &manifests::sample()).unwrap();
    server.page(34, true);
    assert_eq!(
        block_on(reader.queue().pull(None)),
        Err("Binary replacement unavailable".into())
    );
    assert_eq!(reader.received(), b"kept");
    assert_eq!(reader.state().remote.unwrap().revision, 2);
    assert_eq!(reader.state().base.revision, 1);
    assert_eq!(reader.0.cursor.get(), 33);
}

#[test]
fn legacy_base_requires_exact_authenticated_server_content() {
    for (changed, cancelled, stale) in [
        (true, false, false),
        (false, false, false),
        (false, true, false),
        (false, false, true),
    ] {
        let server = Rc::default();
        let a = Client::new(&server);
        let key = id(2).to_string();
        let blob = id(100).to_string();
        let hash = digest(&FileDigest::of(b"before").sha256);
        let remote = RemoteRow {
            entry_id: key.clone(),
            path: Some(PATH.into()),
            revision: 3,
            hash: Some(hash.clone()),
            blob_id: Some(blob.clone()),
            v3: None,
            deleted: false,
            updated_at: 8.,
        };
        let mut next = installed(remote);
        next.base.blob_id = Some(blob.clone());
        block_on(a.blocks().persist(None, next)).unwrap();
        a.edit(b"local edit");
        let before = a.state();
        let envelope = block_on(a.cipher().encrypt_metadata(
            &mutation::Metadata {
                path: PATH.into(),
                hash: Some(if changed { "aa".repeat(32) } else { hash }),
            },
            &mutation::Context {
                entry_id: &key,
                revision: 3,
                op: Operation::Upsert,
                blob_id: Some(&blob),
            },
        ))
        .unwrap();
        server.pages.borrow_mut().push_back(json!({"targetCursor":32,"hasMore":false,"entries":[{
            "entryId":key,"updatedSeq":31,"updatedAt":8,"deleted":false,"revision":3,"encryptedMetadata":envelope,
            "contentRef":{"rootId":blob,"rootKind":"whole"},"rootCipherBytes":50
        }]}));
        server.edit_on_put.set(cancelled);
        if stale {
            server.reject_once.set(Some("stale_revision"));
        }
        let result = block_on(a.queue().push(vec![], || false));
        if cancelled {
            assert!(result.is_err());
            assert!(server.cancelled.get());
            let draft = a.state();
            assert!(draft.editable_v3(crate::VAULT_KEY_VERSION));
            assert_eq!(draft.base.revision, before.base.revision);
            assert_eq!(draft.base.hash, before.base.hash);
            assert_eq!(
                draft.base.v3.unwrap().content_ref,
                Some(ContentRef::WholeV2(id(100)))
            );
            assert_eq!(draft.dirty.unwrap().hash, before.dirty.unwrap().hash);
        } else if stale {
            assert_eq!(result.unwrap().stale_mutations.len(), 1);
            assert_eq!(a.0.markers.borrow()[0].revision, 4);
            assert_eq!(
                block_on(a.queue().push(vec![], || false))
                    .unwrap()
                    .mutations_pushed,
                0
            );
            assert_eq!(server.puts.get(), 1);
        } else if changed {
            assert!(result.is_err());
            assert_eq!(a.state(), before);
            assert_eq!(server.puts.get(), 0);
        } else {
            assert_eq!(result.unwrap().mutations_pushed, 1);
            assert_eq!(a.state().base.revision, 4);
            assert!(a.state().base.v3.is_some());
        }
    }
}

#[test]
fn an_old_echo_cannot_erase_an_edit_after_a_lost_upload_response() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.push(0, b"first").unwrap();
    server.page(33, true);
    a.edit(b"second");
    server.lose_put.set(true);
    assert!(block_on(a.queue().push(vec![], || false)).is_err());
    let pending = a.state();
    block_on(a.queue().pull(None)).unwrap();
    assert_eq!(a.state(), pending);
    assert_eq!(a.received(), b"second");
    assert_eq!(a.0.cursor.get(), 33);
    assert_eq!(server.gets.get(), 0);
}

fn tombstone(seq: u64) -> serde_json::Value {
    json!({
        "entryId":id(3), "updatedSeq":seq, "revision":2, "updatedAt":8,
        "deleted":true, "contentRef":null, "rootCipherBytes":null,
        "encryptedMetadata":json!({"version":3}).to_string()
    })
}

#[test]
fn mixed_pages_install_blocks_without_checkpointing_past_deferred_entries() {
    let reader = Client::scheduled_reader();
    let server = &reader.0.server;
    let mut pages = server.pages.borrow_mut();
    let page = pages.front_mut().unwrap();
    let block = page["entries"][0].take();
    let whole = json!({
        "entryId":id(4), "updatedSeq":32, "revision":1, "updatedAt":8,
        "deleted":false, "contentRef":{"rootKind":"whole","rootId":id(5)},
        "rootCipherBytes":null, "encryptedMetadata":json!({"version":3}).to_string()
    });
    page["entries"] = json!([tombstone(31), whole, block]);
    let replay = page.clone();
    pages.push_back(replay);
    drop(pages);
    for _ in 0..2 {
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.received(), b"from scheduler");
        assert_eq!(reader.0.cursor.get(), 30);
    }
    assert_eq!(server.requests.borrow()[1]["sinceCursor"], 30);
    assert_eq!(server.gets.get(), 1);
}

#[test]
fn a_deleted_server_entry_is_not_an_available_legacy_create_id() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.edit(b"local");
    let before = a.state();
    let mut deleted = tombstone(31);
    deleted["entryId"] = json!(id(2));
    server.pages.borrow_mut().push_back(json!({
        "targetCursor":31, "hasMore":false, "entries":[deleted]
    }));
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        0
    );
    assert_eq!(a.state(), before);
    assert_eq!(server.puts.get(), 0);
}

#[test]
fn a_deferred_page_keeps_its_cursor_when_the_next_page_installs() {
    let reader = Client::scheduled_reader();
    let server = &reader.0.server;
    let entries: Vec<_> = (10..110)
        .map(|n| {
            let mut row = tombstone(31);
            row["entryId"] = json!(id(n));
            row
        })
        .collect();
    server.pages.borrow_mut().push_front(json!({
        "targetCursor":33, "hasMore":true, "entries":entries,
        "nextAfter":{"updatedSeq":31,"entryId":id(109)}
    }));
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 30);
    assert_eq!(server.requests.borrow()[1]["targetCursor"], 33);
}

#[test]
fn incomplete_live_roots_and_tombstones_with_content_reject_the_page() {
    for field in ["rootCipherBytes", "contentRef", "deleted"] {
        let reader = Client::scheduled_reader();
        let mut pages = reader.0.server.pages.borrow_mut();
        let entry = &mut pages.front_mut().unwrap()["entries"][0];
        entry[field] = if field == "deleted" {
            json!(true)
        } else {
            json!(null)
        };
        drop(pages);
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert_eq!(reader.0.cursor.get(), 0);
        assert!(reader.writer().files.borrow().is_empty());
    }
}

mod changes;
mod moves;
mod recovery;
mod scan;

#[test]
fn over_budget_upload_keeps_its_intent_and_can_be_retried() {
    let server = Rc::default();
    let a = Client::new(&server);
    a.edit(b"local");
    let before = a.state();
    a.0.upload_limit.set(4);
    let report = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(report.mutations_pushed, 0);
    assert!(!report.has_more);
    assert_eq!(a.state(), before);
    assert_eq!(a.0.snapshot_reads.get(), 0);
    assert!(server.requests.borrow().is_empty());
    a.0.upload_limit.set(5);
    server.page(32, false);
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
}

#[test]
fn lost_reused_block_reply_resumes_as_a_transfer_on_the_same_path() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"same").unwrap();
    s.lose_put.set(true);
    assert!(a.push(1, b"same").is_err());
    let before = a.state().dirty.unwrap();
    assert_eq!(before.v3, before.base_v3);
    s.lose_put.set(false);
    let report = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(report.mutations_pushed, 1);
    assert_eq!(s.commit.borrow()["transferId"], before.mutation_id);
    assert_eq!(s.puts.get(), 1);
    assert!(a.state().dirty.is_none());
}

#[test]
fn growth_after_queueing_preserves_the_edit_without_a_retry_loop() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"before").unwrap();
    a.edit(b"small");
    let before = a.state();
    a.write(b"now too large");
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert!(!result.has_more);
    assert_eq!(result.mutations_pushed, 0);
    let attempt = a.state();
    assert!(attempt.editable_v3(crate::VAULT_KEY_VERSION));
    let mut original = before.local.unwrap();
    original.local_mtime = None;
    assert_eq!(attempt.local, Some(original));
    assert_eq!(attempt.base, before.base);
    assert_eq!(
        attempt.dirty.unwrap().encrypted_metadata,
        before.dirty.unwrap().encrypted_metadata
    );
    assert_eq!(a.received(), b"now too large");
    assert_eq!(a.budget().usage().reserved, 0.);
}

#[test]
fn cancelled_fresh_upload_can_be_rescanned_and_pushed() {
    for base in [0, 1] {
        let s = Rc::default();
        let a = Client::new(&s);
        if base == 1 {
            a.push(0, b"base").unwrap();
        }
        s.edit_on_put.set(true);
        assert!(a.push(base, b"edit").is_err());
        assert!(s.cancelled.get());
        assert!(a.state().editable_v3(crate::VAULT_KEY_VERSION));
        s.edit_on_put.set(false);
        scan::scan(&a);
        let report = block_on(a.queue().push(vec![], || false)).unwrap();
        assert_eq!(report.mutations_pushed, 1);
        assert_eq!(a.state().base.revision, base + 1);
        assert_eq!(
            a.state().base.hash,
            Some(digest(&FileDigest::of(b"edited").sha256))
        );
    }
}

#[test]
fn a_snapshot_that_outgrows_the_note_grant_is_rediscovered() {
    let s = Rc::default();
    let a = Client::with_budget(&s, pricing::mobile(8 << 20));
    a.0.upload_limit.set(u32::MAX.into());
    s.grow_on_commit.set(Some(4097));
    assert_eq!(a.push(0, b"small"), Ok(33));
    assert_eq!(a.0.digest_limit.get(), 4096);
    assert!(a.state().editable_v3(crate::VAULT_KEY_VERSION));
    assert!(a.state().dirty.is_none());
    assert_eq!(a.received(), vec![7; 4097]);
    scan::scan(&a);
    assert!(a.state().dirty.unwrap().queued_block());
    assert_eq!(
        block_on(a.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(a.state().base.revision, 2);
    assert_eq!(a.budget().usage().reserved, 0.);
}

#[test]
fn late_growth_past_the_block_limit_is_editable_after_receipt_or_echo() {
    for lost in [false, true] {
        let s = Rc::default();
        let a = Client::new(&s);
        a.0.upload_limit.set(12 << 20);
        s.grow_on_commit.set(Some(sync_content::v3::MAX_BLOCK + 1));
        s.wrong_ack.set(lost);
        assert_eq!(a.push(0, b"small").is_err(), lost);
        if lost {
            s.page(33, true);
            block_on(a.queue().pull(None)).unwrap();
        }
        assert_eq!(a.state().base.revision, 1);
        assert!(a.state().editable_v3(crate::VAULT_KEY_VERSION));
        assert_eq!(a.received().len(), sync_content::v3::MAX_BLOCK + 1);
        scan::scan(&a);
        let pending = a.state().dirty.unwrap();
        assert_eq!(pending.base_revision, 1);
        assert!(pending.queued_block());
        assert!(matches!(
            pending.v3.unwrap().content_ref,
            Some(ContentRef::Manifest(_))
        ));
        s.wrong_ack.set(false);
        assert_eq!(
            block_on(a.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            1
        );
        assert_eq!(a.state().base.revision, 2);
    }
}

#[test]
fn unsupported_manifest_installation_does_not_journal_or_block_a_later_note() {
    let reader = Client::scheduled_reader();
    reader.0.upload_limit.set(8 << 20);
    let revision = Revision {
        entry_id: id(3),
        revision: 1,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::Manifest(id(4))),
    };
    let metadata = Metadata {
        path: "large.bin".into(),
        content_key_version: Some(KeyVersion::MIN),
        length: Some(sync_content::v3::MAX_BLOCK as u64 + 1),
        sha256: Some([7; 32]),
    };
    let envelope = block_on(
        reader
            .cipher()
            .v3(id(1), KeyVersion::MIN)
            .seal_revision(revision, &metadata),
    )
    .unwrap();
    let large = json!({
        "entryId":id(3), "updatedSeq":32, "revision":1, "updatedAt":8,
        "deleted":false, "contentRef":{"rootKind":"manifest","rootId":id(4)},
        "rootCipherBytes":64, "encryptedMetadata":envelope
    });
    let server = &reader.0.server;
    server.pages.borrow_mut()[0]["entries"]
        .as_array_mut()
        .unwrap()
        .insert(0, large);
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"from scheduler");
    assert_eq!(reader.0.cursor.get(), 31);
    assert!(reader.0.tables.get(&id(3).to_string()).is_none());
    assert_eq!(server.gets.get(), 1);
}

#[test]
fn closed_reused_block_replays_the_original_receipt_without_a_put() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.push(0, b"same").unwrap();
    s.wrong_ack.set(true);
    assert!(a.push(1, b"same").is_err());
    let original = s.commit.take();
    s.wrong_ack.set(false);
    s.status_error.set(Some("upload_closed"));
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert_eq!(*s.commit.borrow(), original);
    assert_eq!(s.puts.get(), 1);
    assert_eq!(a.state().base.revision, 2);
}

#[test]
fn a_legacy_edit_with_unknown_length_uploads_the_verified_live_file() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.edit(b"legacy");
    let old = a.state();
    let mut next: StateInput = old.clone().into();
    next.local.as_mut().unwrap().local_size = None;
    block_on(a.blocks().persist(Some(old), next)).unwrap();
    a.write(b"newer file");
    s.page(32, false);
    let result = block_on(a.queue().push(vec![], || false)).unwrap();
    assert_eq!(result.mutations_pushed, 1);
    assert!(!result.has_more);
    assert_eq!(s.requests.borrow().len(), 1);
    assert_eq!(s.puts.get(), 1);
    let state = a.state();
    assert_eq!(state.base.v3.unwrap().length, Some(10));
    assert_eq!(
        state.base.hash,
        Some(digest(&FileDigest::of(b"newer file").sha256))
    );
    assert!(state.dirty.is_none());
}

#[test]
fn failed_snapshot_allocation_does_not_block_a_newer_revision() {
    let server = Rc::default();
    let sender = Client::new(&server);
    let reader = Client::with_budget(&server, pricing::mobile(32 << 20));
    reader.0.upload_limit.set(u32::MAX.into());
    reader.writer().compare_bytes.set(true);
    sender.push(0, b"original").unwrap();
    server.page(1, true);
    crate::test_support::run_ready(reader.queue().pull(None)).unwrap();
    let original = reader.state();
    sender.push(1, &manifests::sample()).unwrap();
    server.buffer_unavailable.set(true);
    server.page(2, true);
    crate::test_support::run_ready(reader.queue().pull(None)).unwrap();
    assert!(!server.buffer_unavailable.get());
    assert_eq!(reader.state(), original);
    assert_eq!(reader.0.cursor.get(), 1);
    assert_eq!(reader.budget().usage().reserved, 0.);
    assert_eq!(reader.received(), b"original");
    sender.push(2, b"latest").unwrap();
    server.page(3, true);
    crate::test_support::run_ready(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.received(), b"latest");
    assert_eq!(reader.0.cursor.get(), 3);
}
