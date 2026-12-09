//! Exercise the real pull executor and store transactions with in-memory files.
use super::*;
use crate::recovery::host;
use crate::store::fixture::{Memory, apply, ask};
use sha2::{Digest, Sha256};
use std::rc::Rc;

pub(super) fn hash(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

pub(super) type Files = Rc<RefCell<HashMap<String, Vec<u8>>>>;

pub(super) type Cache = Rc<RefCell<HashMap<String, (String, Vec<u8>)>>>;

struct Prepared {
    path: String,
    bytes: Vec<u8>,
    journal: Option<JournalInput>,
}

pub(super) struct JournalInput {
    pub plan: Value,
    pub ciphertext: Option<Vec<u8>>,
}
#[derive(Default)]
pub(super) struct Disk {
    pub tables: Memory,
    pub identity: Option<roundtrip::Identity>,
    next: Cell<usize>,
    pub changed_paths: RefCell<Vec<String>>,
    pub hidden: HashSet<String>,
    pub files: Files,
    pub blobs: HashMap<String, Vec<u8>>,
    pub cached: Cache,
    pub journals: RefCell<std::collections::BTreeMap<String, host::Stored<Vec<u8>>>>,
    prepared: RefCell<HashMap<String, Rc<Prepared>>>,
    copies: RefCell<HashMap<String, Vec<u8>>>,
    pub conflicts: RefCell<Vec<Conflict>>,
    pub gate: crate::local::events::EventGate,
    pub fail_write: Cell<Option<&'static str>>,
    pub fail_complete: Cell<bool>,
    pub fail_notify: Cell<bool>,
    pub fail_cleanup: Cell<bool>,
    pub invalidated: Cell<bool>,
    pub moves: RefCell<Vec<(String, String)>>,
}

impl Disk {
    pub fn seed(&self, id: &str, path: &str, revision: u64, body: Option<&str>) {
        let hash = body.map(|s| hash(s.as_bytes()));
        if let Some(body) = body {
            self.put(path, body);
        }
        apply(
            &self.tables,
            json!({"upsert":{"entry":{
                "entryId":id, "path":path, "revision":revision, "blobId":id,
                "hash":hash, "deleted":false, "updatedAt":1,
                "localMtime":body.map(|_|123), "localSize":body.map(str::len)
            }}}),
        )
        .unwrap();
    }
    pub fn put(&self, path: &str, body: &str) {
        self.files
            .borrow_mut()
            .insert(path.into(), body.as_bytes().to_vec());
    }
    pub fn text(&self, path: &str) -> Option<String> {
        self.files
            .borrow()
            .get(path)
            .map(|b| String::from_utf8(b.clone()).unwrap())
    }
    pub fn state(&self, id: &str) -> Value {
        ask(&self.tables, json!({"state":id}))
    }
    pub fn edit(&self, id: &str, path: &str, body: &str, revision: u64) {
        self.put(path, body);
        let hash = hash(body.as_bytes());
        let blob = format!("local-{id}");
        apply(
            &self.tables,
            json!({"reconcile":[{
                "entryId":id,
                "local":{
                    "entryId":id, "path":path, "blobId":blob, "hash":hash,
                    "deleted":false, "updatedAt":2
                },
                "dirty":{
                    "entryId":id, "mutationId":format!("edit-{id}"), "op":"upsert",
                    "baseRevision":revision, "blobId":blob, "hash":hash,
                    "encryptedMetadata":path, "createdAt":2
                }
            }]}),
        )
        .unwrap();
    }
    pub fn prepare(&self, r: &Download<'_>, bytes: Vec<u8>, journal: Option<JournalInput>) {
        self.prepared.borrow_mut().insert(
            r.state.entry_id.clone(),
            Rc::new(Prepared {
                path: r.final_path.into(),
                bytes,
                journal,
            }),
        );
    }
    pub fn copy(&self, from: &str, to: &str) {
        self.copies
            .borrow_mut()
            .insert(to.into(), self.files.borrow()[from].clone());
    }
    pub(super) fn write(&self, path: String, bytes: Vec<u8>) -> Result<()> {
        if self.fail_write.get() == Some(path.as_str()) {
            self.fail_write.set(None);
            return Err("write failed".into());
        }
        self.files.borrow_mut().insert(path, bytes);
        Ok(())
    }
}

impl Apply for Disk {
    type Error = String;
    type Tables = Memory;
    fn tables(&self) -> &Memory {
        &self.tables
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.contains(path))
    }
    async fn hash(&self, path: &str) -> Result<Option<String>> {
        Ok(self.files.borrow().get(path).map(|b| hash(b)))
    }
    async fn remove(&self, path: &str) -> Result<bool> {
        Ok(self.files.borrow_mut().remove(path).is_some())
    }
    async fn move_file(&self, from: &str, to: &str) -> Result<()> {
        assert!(self.gate.contains(from) && self.gate.contains(to));
        let mut files = self.files.borrow_mut();
        assert!(!files.contains_key(to), "would overwrite {to}");
        let body = files.remove(from).expect("move source");
        files.insert(to.into(), body);
        self.moves.borrow_mut().push((from.into(), to.into()));
        Ok(())
    }
    fn writable(&self, _: &str) -> Result<()> {
        Ok(())
    }
    async fn only_child(&self, _: &str) -> Result<bool> {
        unreachable!("case-sensitive disk")
    }
    async fn respell(&self, _: &str, _: &str) -> Result<()> {
        unreachable!("case-sensitive disk")
    }
    async fn install(&self, id: &str) -> Result<()> {
        let blob = self.prepared.borrow()[id].clone();
        let path = &blob.path;
        assert!(self.gate.contains(path), "unsuppressed download to {path}");
        self.write(path.clone(), blob.bytes.clone())
    }
    async fn journal(
        &self,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<()> {
        let blob = self.prepared.borrow()[id].clone();
        if let Some(journal) = &blob.journal {
            assert!(self.gate.contains(&blob.path));
            return host::install_download(
                &self.host(self),
                host::Download {
                    plan: &journal.plan,
                    bytes: &blob.bytes,
                    transfer: &(),
                    ciphertext: journal.ciphertext.as_ref(),
                },
                host::InstallPlan {
                    expected,
                    pending,
                    local_path,
                    text,
                    merge_source: None,
                },
                &(),
            )
            .await;
        }
        assert_eq!(self.hash(&blob.path).await?.as_deref(), expected);
        self.install(id).await
    }
    async fn replace(&self, _: &str, _: bool) -> Result<()> {
        unreachable!("no text merge prepared")
    }
    async fn preserve(&self, _: &str) -> Result<bool> {
        unreachable!("no text merge prepared")
    }
    async fn commit_merge(&self, _: &str) -> Result<()> {
        unreachable!("no text merge prepared")
    }
    async fn conflict_copy(&self, path: &str) -> Result<bool> {
        // Local conflict copies must reach the watcher so they can be uploaded.
        assert!(!self.gate.contains(path));
        let bytes = self.copies.borrow_mut().remove(path).unwrap();
        if self.files.borrow().contains_key(path) {
            return Ok(false);
        }
        self.write(path.into(), bytes)?;
        Ok(true)
    }
    fn destination(&self, id: &str) -> Result<ExpectedFile> {
        let prepared = self.prepared.borrow();
        let Prepared { path, bytes, .. } = prepared[id].as_ref();
        Ok(ExpectedFile {
            path: path.clone(),
            hash: Some(hash(bytes)),
        })
    }
    fn event_gate(&self) -> &crate::local::events::EventGate {
        &self.gate
    }
    fn check(&self) -> Result<()> {
        Ok(())
    }
    fn started(&self, _: &FileEvent) -> Result<()> {
        Ok(())
    }
    fn completed(&self, _: &FileEvent) -> Result<()> {
        if self.fail_complete.replace(false) {
            return Err("completion failed".into());
        }
        Ok(())
    }
    fn conflict(&self, e: &Conflict) -> Result<()> {
        self.conflicts.borrow_mut().push(e.clone());
        Ok(())
    }
    fn failed(&self, _: &FileEvent, _: &str) -> Result<()> {
        if self.fail_notify.get() {
            Err("notification failed".into())
        } else {
            Ok(())
        }
    }
    fn changed(&self, paths: Vec<String>) -> String {
        self.changed_paths.replace(paths);
        "stale".into()
    }
    fn notification_error(&self, error: String, notification: String) -> String {
        format!("{error}: {notification}")
    }
    fn invalidate(&self) {
        self.invalidated.set(true)
    }
    async fn cleanup(&self, id: &str) -> Result<()> {
        if self.fail_cleanup.replace(false) {
            Err("cleanup failed".into())
        } else {
            self.journals.borrow_mut().remove(id);
            Ok(())
        }
    }
    fn queued(&self) -> Result<()> {
        Ok(())
    }
}

// Scripted listings use paths as metadata. Paired devices seal actual metadata.
impl crate::mutation::Writer for &Disk {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn uuid(&self) -> Result<String> {
        self.next.set(self.next.get() + 1);
        let prefix = self.identity.as_ref().map_or("observed", |i| i.name);
        Ok(format!("{prefix}-{}", self.next.get()))
    }
    fn now(&self) -> f64 {
        3.
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: crate::mutation::Context<'_>,
    ) -> Result<String> {
        if let Some(i) = &self.identity {
            return i
                .cipher
                .encrypt_metadata(
                    &Metadata {
                        path: path.into(),
                        hash: hash.map(str::to_owned),
                    },
                    &context,
                )
                .await
                .map_err(|e| format!("{e:?}"));
        }
        Ok(path.into())
    }
}
impl crate::local::Paths for &Disk {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a == b)
    }
    async fn decrypt(&self, p: &crate::mutation::Pending) -> Result<String> {
        if let Some(i) = &self.identity {
            return i
                .cipher
                .decrypt_metadata(
                    &p.encrypted_metadata,
                    &p.context().ok_or("invalid revision")?,
                )
                .await
                .map(|m| m.path)
                .map_err(|e| format!("{e:?}"));
        }
        Ok(p.encrypted_metadata.clone())
    }
}
impl crate::local::events::Events for &Disk {
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T> {
        store::query(&self.tables, q).await
    }
    async fn commit(&self, op: store::Op) -> Result<()> {
        store::run(&self.tables, op).await.map(drop)
    }
}
impl crate::local::events::Observer for &Disk {
    type FileRead = ();
    async fn reserve(&self) -> Result<()> {
        unreachable!("pull already reserved the file")
    }
    async fn read_file(&self, _: &()) -> Result<crate::local::events::Content> {
        unreachable!("pull supplies the hash")
    }
}
