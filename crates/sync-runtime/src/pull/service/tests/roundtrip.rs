//! Two independent vaults share only the server's encrypted protocol state.
mod live;
mod merge;
mod scan;
mod selection;
mod upload;
use super::*;
use crate::{
    SyncRuntime, coordinator,
    crypto::Cipher,
    local::Stat,
    operations::{self, PullMode, Runtime},
    push::{self, adapter, workspace},
    reconcile,
    store::Op,
    test_support::TestCrypto,
};
use std::rc::Rc;
use zeroize::Zeroizing;

pub(super) struct Identity {
    modified: Cell<u32>,
    rules: RefCell<Rc<operations::FileSelection>>,
    pub name: &'static str,
    pub cipher: Cipher<TestCrypto>,
}
#[derive(Default)]
pub(super) struct Remote {
    blobs: Rc<RefCell<HashMap<String, Vec<u8>>>>,
    entries: RefCell<HashMap<String, State>>,
    receipts: RefCell<HashMap<String, (Value, Value)>>,
    // Check each attempted base, including rejected requests and duplicate sends.
    expected_bases: RefCell<HashMap<String, VecDeque<u64>>>,
    cursor: Cell<u64>,
    reply: Gate,
    lose_reply: Cell<bool>,
    uploads: Cell<usize>,
}
impl Remote {
    pub fn list(&self, r: &Request) -> Page {
        let mut entries: Vec<_> = self
            .entries
            .borrow()
            .values()
            .filter(|s| {
                s.updated_seq > r.since_cursor
                    && r.entry_ids
                        .as_ref()
                        .is_none_or(|ids| ids.contains(&s.entry_id))
            })
            .cloned()
            .collect();
        entries.sort_by_key(|s| s.updated_seq);
        assert!(entries.len() <= r.limit);
        page(self.cursor.get(), false, entries)
    }
    fn commit(&self, row: Value) -> Value {
        let id = row["entryId"].as_str().unwrap();
        let mutation = row["mutationId"].as_str().unwrap();
        let received = row["baseRevision"].as_u64().unwrap();
        if let Some(expected) = self.expected_bases.borrow_mut().get_mut(id) {
            assert_eq!(
                expected.pop_front(),
                Some(received),
                "unexpected commit for {id}"
            );
        }
        if let Some((original, reply)) = self.receipts.borrow().get(mutation) {
            assert_eq!(original, &row);
            return reply.clone();
        }
        let expected = self.entries.borrow().get(id).map_or(0, |s| s.revision);
        if expected != received {
            return json!({"entryId":id,"mutationId":mutation,"status":"rejected","code":"stale_revision","expectedBaseRevision":expected,"receivedBaseRevision":received});
        }
        let cursor = self.cursor.get() + 1;
        let revision = expected + 1;
        let blob = row["blobId"].as_str();
        self.entries.borrow_mut().insert(
            id.into(),
            State {
                entry_id: id.into(),
                revision,
                updated_seq: cursor,
                updated_at: cursor as f64,
                deleted: row["op"] == "delete",
                blob_id: blob.map(str::to_owned),
                blob_size: blob.map(|b| self.blobs.borrow()[b].len() as f64),
                encrypted_metadata: row["encryptedMetadata"].as_str().unwrap().into(),
            },
        );
        self.cursor.set(cursor);
        let reply = json!({"entryId":id,"mutationId":mutation,"status":"accepted","revision":revision,"cursor":cursor});
        self.receipts
            .borrow_mut()
            .insert(mutation.into(), (row, reply.clone()));
        reply
    }
}

impl crate::SessionStore for Rc<Vault> {
    type Error = String;
    fn missing() -> String {
        "missing store".into()
    }
    fn deferred(&self) -> bool {
        true
    }
    async fn cursor(&self) -> Result<u64> {
        self.as_ref().cursor().await
    }
}
struct Device {
    interrupted: Cell<bool>,
    engine: SyncRuntime<Rc<replica::Server>, Rc<Vault>>,
    vault: Rc<Vault>,
    remote: Rc<Remote>,
}
impl Device {
    fn new(name: &'static str, remote: &Rc<Remote>) -> Self {
        let cipher = || Cipher::new(TestCrypto::default(), Zeroizing::new(vec![7; 32]));
        let engine = SyncRuntime::default();
        let mut vault = Vault::live(vec![], &[]);
        vault.disk.schedule = Some(engine.core.schedule.clone());
        vault.disk.identity = Some(Identity {
            modified: Cell::new(123),
            rules: RefCell::new(selection::DeviceRules::All.build()),
            name,
            cipher: cipher(),
        });
        vault.remote = Some(remote.clone());
        vault.encrypted = Some(payload::Payloads::new(vault.disk.host(
            encrypted::Downloads {
                cipher: cipher(),
                blobs: remote.blobs.clone(),
            },
        )));
        let vault = Rc::new(vault);
        engine.set_store(vault.clone(), Default::default());
        Self {
            interrupted: Cell::new(false),
            engine,
            vault,
            remote: remote.clone(),
        }
    }
    fn disk(&self) -> &Disk {
        &self.vault.disk
    }
    async fn edit(&self, path: &str, body: &str) {
        let modified = &self.disk().identity.as_ref().unwrap().modified;
        modified.set(modified.get() + 1);
        self.disk().put(path, body);
        self.scan().await.unwrap()
    }
    async fn push(&self) -> Result<push::service::PushResult> {
        self.push_priority(vec![]).await
    }
    async fn push_priority(&self, priority: Vec<String>) -> Result<push::service::PushResult> {
        self.engine
            .push(
                &self,
                priority,
                None,
                || Ok(()),
                async || Ok("vault".into()),
                |_, state, policy, vault| {
                    Ok(upload::Session {
                        device: self,
                        writer: self.disk(),
                        state,
                        policy,
                        vault,
                    })
                },
            )
            .await
            .map(|r| r.result)
    }
    async fn pull(&self, mode: PullMode) -> Result<()> {
        self.engine
            .pull::<_, Vault, _>(&self, mode, |store| {
                store.selection.replace(Some(
                    operations::FileOperation::new(&self, true).selection(),
                ));
                (
                    store,
                    Options {
                        atomic_writes: false,
                        ..options()
                    },
                )
            })
            .await
    }
}
const PATH: &str = "private-note.bin";
fn pair() -> (Device, Device) {
    let remote = Rc::new(Remote::default());
    (Device::new("a", &remote), Device::new("b", &remote))
}
#[test]
fn encrypted_push_reaches_an_independent_vault_and_checkpoints_once() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "private body").await;
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.vault.cursor.get(), 1);
        let (row, _) = a.remote.receipts.borrow().values().next().unwrap().clone();
        assert_eq!(row.as_object().unwrap().len(), 6);
        assert!(!row.to_string().contains(PATH));
        assert!(
            !a.remote.blobs.borrow()[row["blobId"].as_str().unwrap()]
                .windows(12)
                .any(|w| w == b"private body")
        );
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("private body"));
        assert_eq!(b.vault.cursor.get(), 1);
        let id = row["entryId"].as_str().unwrap();
        for d in [&a, &b] {
            let state = d.disk().state(id);
            assert_eq!(state["remote"]["revision"], 1);
            assert!(state["dirty"].is_null());
        }
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.downloads.borrow().len(), 1);
    }
    .now_or_never()
    .unwrap()
}
#[test]
fn lost_commit_reply_retries_the_same_mutation_without_uploading_again() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "retry me").await;
        a.remote.lose_reply.set(true);
        assert_eq!(a.push().await.err().as_deref(), Some("reply lost"));
        assert_eq!(a.vault.cursor.get(), 0);
        assert!(store::has_local_changes(a.disk().tables()).await.unwrap());
        assert_eq!(a.push().await.unwrap().mutations_pushed, 1);
        assert_eq!(a.remote.uploads.get(), 1);
        assert_eq!(a.remote.cursor.get(), 1);
        assert_eq!(a.vault.cursor.get(), 1);
        assert!(!store::has_local_changes(a.disk().tables()).await.unwrap());
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("retry me"));
    }
    .now_or_never()
    .unwrap()
}
#[test]
fn stale_push_recovers_both_edits_without_skipping_the_regular_pull() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        a.edit(PATH, "first edit").await;
        b.edit(PATH, "second edit").await;
        a.push().await.unwrap();
        let result = b.push().await.unwrap();
        assert_eq!(result.stale_mutations.len(), 1);
        b.pull(PullMode::Recover(
            result
                .stale_mutations
                .into_iter()
                .map(|s| s.entry_id)
                .collect(),
        ))
        .await
        .unwrap();
        assert_eq!(b.vault.cursor.get(), 1);
        assert_eq!(b.disk().text(PATH).as_deref(), Some("first edit"));
        let copy = b.disk().conflicts.borrow()[0]
            .conflict_path
            .clone()
            .unwrap();
        assert_eq!(b.disk().text(&copy).as_deref(), Some("second edit"));
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.vault.cursor.get(), 2);
        assert_eq!(b.disk().conflicts.borrow().len(), 1);
        (&b).scan().await.unwrap();
        assert!(b.vault.mutations().await.unwrap().is_empty());
        // Conflict copies stay local until the user gives them a regular name.
        b.rename(&copy, "recovered.bin").await;
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(PATH).as_deref(), Some("first edit"));
        assert_eq!(a.disk().text(&copy), None);
        assert_eq!(
            a.disk().text("recovered.bin").as_deref(),
            Some("second edit")
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn acknowledgement_rebinds_an_edit_made_while_the_commit_is_in_flight() {
    async {
        let (a, b) = pair();
        const NOTE: &str = "note.md";
        a.edit(NOTE, "base").await;
        a.push().await.unwrap();
        a.edit(NOTE, "earlier text edit").await;
        a.remote.reply.close();
        let mut pushing = Box::pin(a.push());
        assert!(pushing.as_mut().now_or_never().is_none());
        assert_eq!(a.remote.cursor.get(), 2);
        let newer = "newest local edit";
        a.edit(NOTE, newer).await;
        // Yield after this receipt so the next mutation can be inspected before sending.
        a.interrupted.set(true);
        a.remote.reply.open();
        pushing.await.unwrap();
        let id = a.remote.entries.borrow().keys().next().unwrap().clone();
        let state = a.disk().state(&id);
        let base = state["remote"]["blobId"].as_str().unwrap();
        assert_eq!(
            a.disk().cached.borrow()[base].1,
            a.remote.blobs.borrow()[base]
        );
        let dirty = &state["dirty"];
        assert_eq!(dirty["baseRevision"], 2);
        assert_eq!(dirty["hash"], disk::hash(newer.as_bytes()));
        assert_eq!(a.disk().text(NOTE).as_deref(), Some(newer));
        let pending: Pending = serde_json::from_value(dirty.clone()).unwrap();
        let metadata = a.vault.pending_metadata(&pending).await.unwrap();
        assert_eq!(metadata.path, NOTE);
        assert_eq!(metadata.hash, Some(disk::hash(newer.as_bytes())));
        a.interrupted.set(false);
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(newer));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn failed_write_keeps_the_cursor_for_the_next_pull() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "retry the download").await;
        a.push().await.unwrap();
        b.disk().fail_write.set(Some(PATH));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.vault.cursor.get(), 0);
        assert_eq!(b.disk().text(PATH), None);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(PATH).as_deref(), Some("retry the download"));
        assert_eq!(b.vault.cursor.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn identical_unpushed_text_adopts_remote_identity_and_caches_an_encrypted_base() {
    async {
        let (a, b) = pair();
        let path = "Folder/shared.md";
        let body = "same body";
        a.edit(path, body).await;
        b.edit(path, body).await;
        let stat = b.disk().stat_for(path).unwrap();
        let draft = b.vault.mutations().await.unwrap().pop().unwrap().entry_id;
        a.push().await.unwrap();
        let entry = a.remote.entries.borrow().values().next().unwrap().clone();
        let blob = entry.blob_id.as_deref().unwrap();
        // Adoption must work even when the server cannot serve the blob.
        a.remote.blobs.borrow_mut().remove(blob);
        b.pull(PullMode::Scheduled).await.unwrap();

        assert_eq!(b.vault.cursor.get(), 1);
        assert!(b.vault.downloads.borrow().is_empty());
        assert!(b.disk().conflicts.borrow().is_empty());
        assert_eq!(b.disk().files.borrow().len(), 1);
        assert_eq!(b.disk().text(path).as_deref(), Some(body));
        assert!(b.disk().state(&draft).is_null());
        assert!(b.vault.mutations().await.unwrap().is_empty());
        let row: store::EntryRow =
            store::query(b.disk().tables(), Query::Entry(entry.entry_id.clone()))
                .await
                .unwrap();
        assert_eq!(row.entry_id, entry.entry_id);
        assert_eq!(row.path.as_deref(), Some(path));
        assert_eq!(row.revision, 1);
        assert_eq!(row.blob_id.as_deref(), Some(blob));
        assert_eq!(row.hash, Some(disk::hash(body.as_bytes())));
        assert_eq!(row.local_mtime, Some(stat.mtime));
        assert_eq!(row.local_size, Some(stat.size));
        let host = &b.vault.encrypted.as_ref().unwrap().host;
        let (hash, bytes) = host.cached.borrow()[blob].clone();
        assert_eq!(hash, disk::hash(body.as_bytes()));
        assert_eq!(
            host.context
                .cipher
                .decrypt_blob(&bytes, blob)
                .await
                .unwrap(),
            body.as_bytes()
        );
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn same_path_keeps_both_remote_files_even_after_an_interrupted_write() {
    for interrupt in [false, true] {
        async {
            let (a, b) = pair();
            let c = Device::new("c", &a.remote);
            let path = "Folder/shared.md";
            let copy = "Folder/shared.sync-conflict-20260102-030405.md";
            a.edit(path, "first").await;
            b.edit(path, "second").await;
            a.push().await.unwrap();
            b.push().await.unwrap();
            let first = a.vault.owner(path).await.unwrap().unwrap().entry_id;
            let second = b.vault.owner(path).await.unwrap().unwrap().entry_id;
            if interrupt {
                c.disk().fail_write.set(Some(copy));
                assert_eq!(
                    c.pull(PullMode::Scheduled).await.unwrap_err(),
                    "write failed"
                );
                assert_eq!(c.disk().text(path).as_deref(), Some("first"));
                assert_eq!(c.disk().text(copy), None);
                assert_eq!(c.vault.cursor.get(), 0);
                assert_eq!(c.disk().journals.borrow().len(), 2);
                assert!(c.disk().gate.is_empty());
            }

            c.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(c.vault.cursor.get(), 2);
            assert!(c.disk().journals.borrow().is_empty());
            assert_eq!(c.disk().files.borrow().len(), 2);
            assert_eq!(c.disk().text(path).as_deref(), Some("first"));
            assert_eq!(c.disk().text(copy).as_deref(), Some("second"));
            assert_eq!(
                c.vault
                    .entry(&first)
                    .await
                    .unwrap()
                    .unwrap()
                    .path
                    .as_deref(),
                Some(path)
            );
            assert_eq!(
                c.vault
                    .entry(&second)
                    .await
                    .unwrap()
                    .unwrap()
                    .path
                    .as_deref(),
                Some(copy)
            );
            let conflicts = c.disk().conflicts.borrow();
            assert_eq!(conflicts.len(), 1);
            assert_eq!(conflicts[0].entry_id, second);
            assert_eq!(conflicts[0].reason, "remote_path_collision");
            assert_eq!(conflicts[0].original_path, path);
            assert_eq!(conflicts[0].conflict_path.as_deref(), Some(copy));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn replay_preserves_an_edit_made_after_an_interrupted_download() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "base").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        a.edit(PATH, "remote").await;
        a.push().await.unwrap();
        b.disk().fail_write.set(Some(PATH));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.vault.cursor.get(), 1);
        assert_eq!(b.disk().journals.borrow().len(), 1);
        b.disk().put(PATH, "independent edit");
        b.vault
            .recover(&b.engine.coordinator().unwrap())
            .await
            .unwrap();
        assert!(b.disk().journals.borrow().is_empty());
        assert_eq!(b.disk().text(PATH).as_deref(), Some("independent edit"));
        assert_eq!(b.vault.cursor.get(), 1);
    }
    .now_or_never()
    .unwrap()
}

impl Disk {
    pub(super) fn selection(&self, path: &str, deleted: bool) -> Option<crate::rules::Selection> {
        self.identity
            .as_ref()
            .map(|i| i.rules.borrow().rules.select(path, deleted))
    }
}
