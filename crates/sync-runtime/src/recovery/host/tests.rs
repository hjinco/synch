use crate::test_support::run_immediate as run;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
};
use sync_content::ports;

use crate::test_support::TestCrypto;
use futures_util::FutureExt;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use zeroize::Zeroizing;

use super::{install::capture_source, replay::merge_io, *};
use crate::{
    execution::coordinator::{self, Coordinator},
    test_support::Memory,
};
use sync_vault_store::{Plan, Tables};

#[derive(Debug, PartialEq)]
enum Error {
    Stale,
    Changed(Vec<String>),
    Invalid(String),
    Crypto(String),
    Store(String),
}

type Journal = (Intent, Option<Vec<u8>>, Option<Vec<u8>>);

/// An in-memory vault, journal table and entry store that logs each side effect.
struct Fake {
    cipher: crypto::Cipher<TestCrypto<Error>>,
    tables: Memory,
    files: RefCell<BTreeMap<String, Vec<u8>>>,
    journals: RefCell<BTreeMap<String, Journal>>,
    staged: RefCell<BTreeMap<String, Vec<u8>>>,
    cached: RefCell<BTreeMap<String, Vec<u8>>>,
    fail_replace: Cell<bool>,
    reservation: TestReservation,
    fail_remote: Cell<bool>,
    fail_cleanup: Cell<bool>,
    journal_saved: crate::test_support::Gate,
    journal_reads: Cell<usize>,
    stale_read: Cell<bool>,
    stale_cleanup: Cell<bool>,
    excluded: Cell<Option<&'static str>>,

    log: RefCell<Vec<String>>,
    ids: Cell<u32>,
    /// Bytes the next write leaves behind before failing.
    torn: RefCell<Option<Vec<u8>>>,
    competing_create: RefCell<Option<Result<Vec<u8>, Error>>>,
}

impl Fake {
    fn note_state(&self) -> Value {
        sync_vault_store::fixture::ask(&self.tables, json!({"state":"note"}))
    }

    fn new(files: &[(&str, &str)]) -> Self {
        Self {
            cipher: crypto::Cipher::new(
                TestCrypto(|e| Error::Crypto(e.to_string())),
                Zeroizing::new(vec![7; 32]),
            ),
            tables: Memory::default(),
            files: RefCell::new(
                files
                    .iter()
                    .map(|(path, body)| (path.to_string(), body.as_bytes().to_vec()))
                    .collect(),
            ),
            journals: RefCell::default(),
            staged: RefCell::default(),
            cached: RefCell::default(),
            fail_replace: Cell::default(),
            reservation: TestReservation::default(),
            fail_remote: Cell::default(),
            fail_cleanup: Cell::default(),
            journal_saved: Default::default(),
            journal_reads: Cell::default(),
            stale_read: Cell::default(),
            stale_cleanup: Cell::default(),
            excluded: Cell::default(),

            log: RefCell::default(),
            ids: Cell::new(0),
            torn: RefCell::default(),
            competing_create: RefCell::default(),
        }
    }

    fn write_bytes(&self, path: &str, bytes: &[u8]) -> Result<(), Error> {
        let mut files = self.files.borrow_mut();
        if let Some(torn) = self.torn.borrow_mut().take() {
            files.insert(path.into(), torn);
            return Err(Error::Invalid("interrupted write".into()));
        }
        files.insert(path.into(), bytes.to_vec());
        Ok(())
    }

    fn text(&self, path: &str) -> Option<String> {
        let files = self.files.borrow();
        files
            .get(path)
            .map(|bytes| String::from_utf8(bytes.clone()).unwrap())
    }

    fn record(&self, event: impl Into<String>) {
        self.log.borrow_mut().push(event.into());
    }

    fn logged(&self) -> Vec<String> {
        self.log.borrow().clone()
    }

    fn missing(path: &str) -> Error {
        Error::Invalid(format!("missing {path}"))
    }
}

fn sha256(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[derive(Clone, Default)]
struct TestReservation {
    reserved: std::rc::Rc<Cell<bool>>,
    reject_reservation: bool,
}

impl Reservation for TestReservation {
    type Error = Error;
    fn retain(&self, bytes: f64) -> Result<(), Error> {
        if self.reject_reservation {
            return Err(Error::Invalid(format!("reservation denied: {bytes}")));
        }
        Ok(())
    }
    fn pin(&self) -> Result<sync_resources::memory::Hold, Self::Error> {
        Ok(Default::default())
    }
    fn release(&self) {
        assert!(self.reserved.replace(false));
    }
}
impl ports::Read for Fake {
    async fn read(&self, path: &str) -> Result<Vec<u8>, Error> {
        let files = self.files.borrow();
        files.get(path).cloned().ok_or_else(|| Self::missing(path))
    }
}
impl ports::Hash for Fake {
    type Error = Error;
    type Bytes = Vec<u8>;
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>), Error> {
        Ok((sha256(&bytes), bytes))
    }
}
impl ports::Stages<Error> for Fake {
    type Transfer = ();
    async fn begin(&self, _: &(), _: &str) -> Result<(), Error> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> std::result::Result<(), Error> {
        Ok(())
    }
}

impl sync_vault_io::VaultContent for Fake {
    type Reservation = TestReservation;
    async fn exists(&self, path: &str) -> Result<bool, Error> {
        Ok(self.files.borrow().contains_key(path))
    }
    async fn size(&self, path: &str) -> Result<f64, Error> {
        let files = self.files.borrow();
        let bytes = files.get(path).ok_or_else(|| Self::missing(path))?;
        Ok(bytes.len() as f64)
    }
    fn comparable(&self, _: &Vec<u8>, path: &str) -> Result<bool, Error> {
        Ok(path.ends_with(".md"))
    }
}
impl WriteGuard<Error> for Fake {
    fn write_check(&self) -> crate::execution::coordinator::Check<'_, Error> {
        &|_| Ok(())
    }
    fn invalid(message: &str) -> Error {
        Error::Invalid(message.into())
    }
}

impl EntryWrites<Error> for Fake {
    async fn run(&self, op: Op) -> Result<(), Error> {
        if matches!(op, Op::ApplyRemote(_)) && self.fail_remote.replace(false) {
            return Err(Error::Store("interrupted commit".into()));
        }
        let plan = Plan::new(op);
        self.record(format!("store {}", plan.reads().op));
        self.tables.transact(plan).await.map_err(Error::Store)?;
        Ok(())
    }
}

impl JournalIo<Error, Vec<u8>> for Fake {
    async fn journal_ids(&self) -> Result<Vec<String>, Error> {
        Ok(self.journals.borrow().keys().cloned().collect())
    }
    async fn journal(&self, id: &str) -> Result<Option<Stored<Vec<u8>>>, Error> {
        self.journal_reads.set(self.journal_reads.get() + 1);
        if self.stale_read.replace(false) {
            return Err(Error::Stale);
        }
        let journals = self.journals.borrow();
        Ok(journals
            .get(id)
            .cloned()
            .map(|(intent, source, target)| Stored {
                intent,
                source,
                target,
            }))
    }
    async fn put_journal(&self, journal: &Stored<Vec<u8>>) -> Result<(), Error> {
        let id = journal.intent.entry_id().to_owned();
        self.record(format!("journal {id}"));
        let stored = (
            journal.intent.clone(),
            journal.source.clone(),
            journal.target.clone(),
        );
        self.journals.borrow_mut().insert(id, stored);
        self.journal_saved.wait().await;
        Ok(())
    }
    async fn remove_journal(&self, id: &str) -> Result<(), Error> {
        if self.stale_cleanup.replace(false) {
            return Err(Error::Stale);
        }
        if self.fail_cleanup.replace(false) {
            return Err(Error::Store("cleanup interrupted".into()));
        }
        self.record(format!("forget {id}"));
        self.journals.borrow_mut().remove(id);
        Ok(())
    }
}

impl FileIo for Fake {
    fn changed(&self, paths: Vec<String>) -> Error {
        Error::Changed(paths)
    }
    fn is_changed(&self, error: &Error) -> bool {
        matches!(error, Error::Changed(_))
    }
    fn local_time(&self, _: f64) -> Result<LocalTime, Error> {
        Ok(LocalTime {
            year: 2026,
            month: 1,
            day: 2,
            hour: 3,
            minute: 4,
            second: 5,
        })
    }

    async fn kind(&self, path: &str) -> Result<Option<PathKind>, Error> {
        Ok(self
            .files
            .borrow()
            .contains_key(path)
            .then_some(PathKind::File))
    }
    async fn folder(&self, path: &str) -> Result<bool, Error> {
        Ok(path.is_empty())
    }
    async fn write_if_absent(
        &self,
        path: &str,
        bytes: &Vec<u8>,
        operation: &str,
    ) -> Result<bool, Error> {
        self.record(format!("create {path} as {operation}"));
        let mut files = self.files.borrow_mut();
        if files.contains_key(path) {
            return Ok(false);
        }
        if let Some(saved) = self.competing_create.borrow_mut().take() {
            files.insert(path.into(), saved?);
            return Ok(false);
        }
        drop(files);
        self.write_bytes(path, bytes)?;
        Ok(true)
    }
    fn creates_atomically(&self) -> bool {
        true
    }
    async fn replace_if_unchanged(
        &self,
        path: &str,
        expected: &Vec<u8>,
        bytes: &Vec<u8>,
    ) -> Result<bool, Error> {
        self.record(format!("replace {path}"));
        if self.fail_replace.replace(false) {
            return Err(Error::Invalid("interrupted write".into()));
        }
        if self.files.borrow().get(path) != Some(expected) {
            return Ok(false);
        }
        self.write_bytes(path, bytes)?;
        Ok(true)
    }
    async fn write(&self, path: &str, bytes: &Vec<u8>) -> Result<(), Error> {
        self.record(format!("write {path}"));
        self.write_bytes(path, bytes)
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), Error> {
        self.record(format!("rename {from} {to}"));
        let mut files = self.files.borrow_mut();
        let bytes = files.remove(from).ok_or_else(|| Self::missing(from))?;
        files.insert(to.into(), bytes);
        Ok(())
    }
    async fn discard_staged(&self, operation: &str) -> Result<(), Error> {
        self.record(format!("discard {operation}"));
        self.staged.borrow_mut().remove(operation);
        Ok(())
    }
    async fn restore_files(&self) -> Result<(), Error> {
        Ok(())
    }
    fn conflict(&self, event: &Conflict<'_>) -> Result<(), Error> {
        self.record(format!("conflict {}", event.conflict_path));
        Ok(())
    }
    fn uuid(&self) -> Result<String, Error> {
        self.ids.set(self.ids.get() + 1);
        Ok(format!("id-{}", self.ids.get()))
    }
    fn now(&self) -> f64 {
        1_000.0
    }
}

impl BlobIo for Fake {
    type Crypto = TestCrypto<Error>;

    fn cipher(&self) -> &crypto::Cipher<TestCrypto<Error>> {
        &self.cipher
    }
    async fn cached(&self, id: &str) -> Result<Option<(Option<String>, Vec<u8>)>, Error> {
        Ok(self
            .cached
            .borrow()
            .get(id)
            .cloned()
            .map(|bytes| (None, bytes)))
    }
    async fn cache(&self, blob_id: &str, _: &str, bytes: &Vec<u8>, _: &str) -> Result<(), Error> {
        self.cached
            .borrow_mut()
            .insert(blob_id.into(), bytes.clone());
        self.record(format!("cache {blob_id}"));
        Ok(())
    }
}

impl Host for Fake {
    async fn reserve_exclusive(&self) -> Result<TestReservation, Error> {
        assert!(!self.reservation.reserved.replace(true));
        Ok(self.reservation.clone())
    }

    async fn excluded(&self, path: &str) -> Result<bool, Error> {
        Ok(self.excluded.get() == Some(path))
    }

    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>, Error> {
        sync_vault_store::local_at(&self.tables, path)
            .await
            .map_err(Error::Store)
    }
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, Error> {
        sync_vault_store::query(&self.tables, query)
            .await
            .map_err(Error::Store)
    }

    fn queued(&self) -> Result<(), Error> {
        Ok(())
    }
}

const BASE: &str = "Title\n\noriginal line\n";
const REMOTE: &str = "Remote title\n\noriginal line\n";

/// Journals and installs the remote text over `note.md`.
fn install_remote(host: &Fake) -> Result<bool, Error> {
    install_at(host, "note.md", true)
}

fn install_at(host: &Fake, path: &str, replace: bool) -> Result<bool, Error> {
    run(install_async(
        host,
        path,
        replace,
        &sync_trace::Scope::default(),
    ))
}

async fn install_async(
    host: &Fake,
    path: &str,
    replace: bool,
    trace: &sync_trace::Scope,
) -> Result<bool, Error> {
    let bytes = REMOTE.as_bytes().to_vec();
    let ciphertext = host.cipher.encrypt_blob(&bytes, "remote").await.unwrap();
    let remote_hash = sha256(&bytes);
    let (_, content) = blob::decrypt(
        &host.cipher,
        &ciphertext,
        "remote",
        Some(&remote_hash),
        Fake::invalid,
    )
    .await?
    .verify(|bytes| host.hash(bytes), || Fake::invalid("hash mismatch"))
    .await?;
    let expected = sha256(BASE.as_bytes());
    install_download(
        host,
        Download {
            revision: &DownloadRevision {
                entry_id: "note".into(),
                revision: 3,
                updated_at: 5.,
                blob: Blob {
                    blob_id: "remote".into(),
                    hash: remote_hash,
                },
            },
            path,
            previous: None,
            transfer: &(),
            ciphertext: Some(&ciphertext),
        },
        &content,
        InstallPlan {
            trace,
            expected: replace.then_some(expected.as_str()),
            pending: None,
            text: path.ends_with(".md"),
            capture_id: None,
            merge_source: None,
            local_path: None,
        },
        &host.reservation,
    )
    .await
}

#[test]
fn an_edit_during_journal_persistence_cancels_the_unwritten_download() {
    let host = Fake::new(&[("note.md", BASE)]);
    host.journal_saved.close();
    let trace = sync_trace::Scope::default();
    let mut installing = std::pin::pin!(install_async(&host, "note.md", true, &trace));
    assert!(installing.as_mut().now_or_never().is_none());
    assert!(host.journals.borrow().contains_key("note"));
    host.write_bytes("note.md", b"independent edit").unwrap();
    host.journal_saved.open();
    assert_eq!(run(installing), Ok(false));
    assert_eq!(host.text("note.md").as_deref(), Some("independent edit"));
    assert!(host.journals.borrow().is_empty());
}

#[test]
fn a_new_file_claimed_during_journaling_is_never_overwritten() {
    let host = Fake::new(&[]);
    host.journal_saved.close();
    let recorder = sync_trace::Recorder::new(Default::default());
    let scope = recorder.observer().scope();
    let mut installing = std::pin::pin!(install_async(&host, "photo.png", false, &scope));
    assert!(installing.as_mut().now_or_never().is_none());
    assert!(host.journals.borrow().contains_key("note"));
    assert!(host.files.borrow().is_empty());
    host.write_bytes("photo.png", b"local").unwrap();
    host.journal_saved.open();
    assert_eq!(run(installing), Ok(false));
    assert_eq!(host.text("photo.png").as_deref(), Some("local"));
    assert!(host.journals.borrow().is_empty());
    assert!(!host.logged().iter().any(|e| e == "write photo.png"));
    use sync_trace::evidence::{
        Detail,
        legacy::Legacy,
        pull::{Effect, Method, ResultKind},
    };
    let log = recorder.finish();
    let events: Vec<_> = crate::analysis::evidence(&log)
        .map(|(_, e)| e.detail)
        .collect();
    assert_eq!(
        events,
        [
            Detail::Legacy(Legacy::Journal),
            Detail::Legacy(Legacy::Journaled(ResultKind::Applied)),
            Detail::Effect(Effect::Write(Method::Create)),
            Detail::Effect(Effect::Written(ResultKind::Declined)),
            Detail::Legacy(Legacy::Cancelled(ResultKind::Applied)),
        ]
    );
}

#[test]
fn replay_of_a_torn_first_download_preserves_the_prefix_and_is_idempotent() {
    let host = Fake::new(&[]);
    let prefix = REMOTE.as_bytes()[..7].to_vec();
    *host.torn.borrow_mut() = Some(prefix.clone());
    assert_eq!(
        install_at(&host, "note.md", false),
        Err(Error::Invalid("interrupted write".into()))
    );
    let state = Coordinator::default();
    let recover = || run(crate::recovery::recover(&state, &NoOwners, &host)).unwrap();
    assert!(recover());
    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
    assert_eq!(
        host.files.borrow()["note.sync-conflict-20260102-030405.md"],
        prefix
    );
    assert!(host.journals.borrow().is_empty());
    let row: Value = host.note_state();
    assert_eq!(row["remote"]["revision"], 3);
    assert_eq!(row["remote"]["hash"], sha256(REMOTE.as_bytes()));
    assert!(row["dirty"].is_null());
    let log = host.logged();
    assert!(recover());
    let replayed: Value = host.note_state();
    assert_eq!(replayed, row);
    assert_eq!(host.logged(), log);
}

#[test]
fn a_download_without_local_spelling_uses_the_remote_path_and_preserves_move_evidence() {
    let mut stored = json!({
        "kind": "download", "entryId": "note", "path": "note.md", "revision": 3,
        "remoteUpdatedAt": 1, "journalId": "stage", "createdAt": 2,
        "target": {"blobId": "remote", "hash": "remote-hash"}
    });
    for restore in [None, Some(false), Some(true)] {
        if let Some(restore) = restore {
            stored["displaced"] = json!({"path": "backup.md", "restorePrevious": restore});
        }
        let intent: DownloadIntent = serde_json::from_value(stored.clone()).unwrap();
        let metadata = intent.metadata();
        assert_eq!(metadata.installed_path, "note.md");
        assert_eq!(metadata.source_hash, None);
        assert_eq!(metadata.restore_previous, restore);
    }
}

#[test]
fn replay_keeps_the_remote_path_distinct_from_the_installed_spelling() {
    let host = Fake::new(&[("note.md", BASE)]);
    assert!(install_remote(&host).unwrap());
    // The local directory spelling can differ from the remote metadata.
    let mut journals = host.journals.borrow_mut();
    let Intent::Download(intent) = &mut journals.get_mut("note").unwrap().0 else {
        panic!("expected a download journal");
    };
    intent.local_path = Some("note.md".into());
    intent.path = "Note.md".into();
    drop(journals);

    let files = host.files.borrow().clone();
    assert!(
        run(crate::recovery::recover(
            &Coordinator::default(),
            &NoOwners,
            &host
        ))
        .unwrap()
    );
    let row = host.note_state();
    assert_eq!(row["remote"]["path"], "Note.md");
    assert_eq!(row["local"]["path"], "note.md");
    assert_eq!(*host.files.borrow(), files);
    assert!(host.journals.borrow().is_empty());
}

#[test]
fn install_journals_the_replaced_file_before_writing() {
    let host = Fake::new(&[("note.md", BASE)]);
    assert!(install_remote(&host).unwrap());

    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
    assert_eq!(host.logged(), ["journal note", "replace note.md"]);
    let (intent, source, _) = host.journals.borrow()["note"].clone();
    let Intent::Download(intent) = intent else {
        panic!("expected a download journal");
    };
    let blob = intent.source.expect("the replaced file is kept");
    assert_eq!(blob.hash, sha256(BASE.as_bytes()));
    let kept = run(host.cipher.decrypt_blob(&source.unwrap(), &blob.blob_id)).unwrap();
    assert_eq!(kept, BASE.as_bytes());
}

#[test]
fn install_refuses_a_file_changed_since_planning() {
    let edited = "Title\n\nedited after planning\n";
    let host = Fake::new(&[("note.md", edited)]);

    assert_eq!(install_remote(&host), Ok(false));
    assert_eq!(host.text("note.md").as_deref(), Some(edited));
    assert_eq!(host.logged(), Vec::<String>::new());
}

#[test]
fn recovery_copies_keep_one_staged_write_identity_across_attempts() {
    let host = Fake::new(&[]);
    let files = Files {
        host: &host,
        reservation: host.reservation.clone(),
    };
    let bytes = b"partial".to_vec();
    let stage = |hash: &str| run(files.copy("note", "note.md", 1_000.0, (hash, &bytes))).unwrap();

    let copy = stage("h1");
    assert_eq!(copy.operation, stage("h1").operation);
    assert_ne!(copy.operation, stage("h2").operation);
    assert!(run(copy.save()).unwrap());
    let saved = "note.sync-conflict-20260102-030405.md";
    assert_eq!(
        host.logged(),
        [
            format!("create {saved} as {}", copy.operation),
            format!("conflict {saved}"),
        ]
    );
}

fn merge_intent() -> MergeIntent {
    serde_json::from_value(json!({
        "entryId": "note",
        "path": "note.md",
        "sourceHash": "local-hash",
        "sourceMutationId": "local-edit",
        "remoteUpdatedAt": 5,
        "staged": {"sourceBlobId": "source", "sourceCiphertext": "", "mergedCiphertext": ""},
        "mutation": {
            "entryId": "note", "mutationId": "merge", "baseRevision": 3, "baseBlobId": "remote",
            "baseHash": "remote-hash", "blobId": "merged", "hash": "merged-hash",
            "createdAt": 9, "encryptedMetadata": "sealed",
        },
    }))
    .unwrap()
}

#[test]
fn preserving_a_merge_requires_capacity_before_decoding() {
    let host = Fake::new(&[]);
    let mut intent = merge_intent();
    intent.keep_source = Some(true);
    intent.staged.as_mut().unwrap().merged_ciphertext = "AAAA".into();
    let mut reservation = host.reservation.clone();
    reservation.reject_reservation = true;
    let replay = merge_io(&host, reservation, intent);
    assert_eq!(
        run(replay.copy()),
        Err(Error::Invalid("reservation denied: 16".into()))
    );
    assert!(host.files.borrow().is_empty());
}

#[test]
fn merge_replay_distinguishes_the_remote_base_from_staged_and_installed_edits() {
    let mut intent = merge_intent();
    let base = intent.base();
    assert_eq!(base.revision, Some(3));
    assert_eq!(base.blob_id.as_deref(), Some("remote"));
    assert_eq!(base.hash.as_deref(), Some("remote-hash"));
    assert_eq!(base.updated_at, 5.);
    let prepared = intent.metadata();
    assert_eq!(prepared.merged_hash, "merged-hash");
    assert_eq!(prepared.source_mutation_id, "local-edit");
    assert!(prepared.staged);
    assert!(!prepared.installed && !prepared.keep_source);

    intent.staged = None;
    intent.keep_source = Some(true);
    intent.installed = Some(true);
    let installed = intent.metadata();
    assert!(!installed.staged);
    assert!(installed.installed && installed.keep_source);
    assert_eq!(intent.base(), base);
}

#[test]
fn replay_rejects_an_invalid_clock_before_saving_local_state() {
    let host = Fake::new(&[]);
    let replay = merge_io(&host, host.reservation.clone(), merge_intent());
    let change = Update {
        entry_id: "note".into(),
        local: Some(Row {
            updated_at: f64::NAN,
            ..Default::default()
        }),
        ..Default::default()
    };
    assert_eq!(
        run(replay.save_update(change)),
        Err(Error::Invalid("Invalid sync update".into()))
    );
    assert!(host.tables.get("note").is_none());
}

#[test]
fn conditional_merge_removes_only_a_known_unwritten_intent() {
    let host = Fake::new(&[("note.md", "local")]);
    let intent = merge_intent();
    let merged = b"merged".to_vec();
    let replace = |source: &[u8]| {
        run(replace_text(
            &host,
            "note.md",
            &source.to_vec(),
            &merged,
            &(),
            Some(&intent),
        ))
    };

    assert_eq!(replace(b"stale"), Ok(false));
    assert!(host.journals.borrow().is_empty());
    assert_eq!(host.files.borrow()["note.md"], b"local");

    host.torn.replace(Some(b"mer".to_vec()));
    assert_eq!(
        replace(b"local"),
        Err(Error::Invalid("interrupted write".into()))
    );
    let installed = || match &host.journals.borrow()["note"].0 {
        Intent::Merge(intent) => intent.installed,
        _ => panic!("expected merge journal"),
    };
    assert_eq!(installed(), None);
    assert_eq!(host.files.borrow()["note.md"], b"mer");

    replace(b"mer").unwrap();
    assert_eq!(installed(), Some(true));
    assert_eq!(host.files.borrow()["note.md"], merged);
}

#[test]
fn a_merge_is_marked_installed_before_its_upload_is_committed() {
    let mut host = Fake::new(&[]);
    host.tables
        .blobs
        .get_mut()
        .insert("remote".into(), Some("remote-hash".into()));
    let io = merge_io(&host, host.reservation.clone(), merge_intent());

    run(io.mark_installed()).unwrap();
    run(MergeIo::commit_merge(&io)).unwrap();

    assert_eq!(
        host.logged(),
        [
            "journal note",
            "store applyRemote",
            "store markDirty",
            "store applyLocal"
        ]
    );
    let (intent, _, _) = host.journals.borrow()["note"].clone();
    let Intent::Merge(intent) = intent else {
        panic!("expected a merge journal");
    };
    assert_eq!(intent.installed, Some(true));
    assert!(
        intent.staged.is_some(),
        "the staged merge stays recoverable"
    );
    let state: Value = host.note_state();
    assert_eq!(state["remote"]["revision"], 3);
    assert_eq!(state["dirty"]["mutationId"], "merge");
    assert_eq!(state["dirty"]["baseRevision"], 3);
    assert_eq!(state["local"]["hash"], "merged-hash");
}

/// No other entry owns the journal's paths.
struct NoOwners;

impl coordinator::Store for NoOwners {
    type Error = Error;
    async fn owner(&self, _: &str) -> Result<Option<String>, Error> {
        Ok(None)
    }
    async fn path(&self, _: &str) -> Result<Option<String>, Error> {
        Ok(None)
    }
    fn stale(&self) -> Error {
        Error::Stale
    }
    fn changed(&self, error: &Error) -> bool {
        matches!(error, Error::Stale)
    }
}

/// Installs the remote text until the write tears after its first `torn` bytes.
fn tear_download(host: &Fake, torn: usize) -> Vec<u8> {
    let torn = REMOTE.as_bytes()[..torn].to_vec();
    *host.torn.borrow_mut() = Some(torn.clone());
    let interrupted = install_remote(host);
    assert_eq!(interrupted, Err(Error::Invalid("interrupted write".into())));
    assert_eq!(host.files.borrow()["note.md"], torn);
    torn
}

#[test]
fn obsolete_download_cleans_its_stage_and_journal_without_replaying_over_a_newer_file() {
    let host = Fake::new(&[("note.md", BASE)]);
    tear_download(&host, 7);
    let stage = match &host.journals.borrow()["note"].0 {
        Intent::Download(intent) => {
            assert_eq!(intent.revision, 3);
            intent.journal_id.clone()
        }
        Intent::Merge(_) => panic!("expected a download journal"),
    };
    host.staged
        .borrow_mut()
        .insert(stage.clone(), REMOTE.as_bytes().to_vec());
    let latest = b"revision five";
    host.write_bytes("note.md", latest).unwrap();
    sync_vault_store::fixture::apply(
        &host.tables,
        json!({"upsert": {
            "entry": {"entryId":"note","path":"note.md","revision":5,"blobId":"latest",
                      "hash":sha256(latest),"deleted":false,"updatedAt":9},
            "localPath":"note.md", "withBlob":false
        }}),
    )
    .unwrap();
    let state = Coordinator::default();
    let read_entry = || host.note_state();
    let before = read_entry();
    assert_eq!(before["remote"]["revision"], 5);
    host.log.borrow_mut().clear();
    for _ in 0..2 {
        assert!(run(crate::recovery::recover(&state, &NoOwners, &host)).unwrap());
        assert_eq!(read_entry(), before);
        assert_eq!(host.files.borrow()["note.md"], latest);
        assert_eq!(host.files.borrow().len(), 1);
        assert!(host.staged.borrow().is_empty());
        assert!(host.journals.borrow().is_empty());
        assert_eq!(
            host.logged(),
            [format!("discard {stage}"), "forget note".into()]
        );
    }
}

#[test]
fn stale_discovery_retries_but_a_stale_cleanup_leaves_the_installed_file_for_next_pass() {
    let host = Fake::new(&[("note.md", BASE)]);
    tear_download(&host, 7);
    host.stale_read.set(true);
    host.stale_cleanup.set(true);
    let (mut second, source, target) = host.journals.borrow()["note"].clone();
    let Intent::Download(intent) = &mut second else {
        unreachable!()
    };
    intent.entry_id = "other".into();
    intent.path = "other.md".into();
    intent.journal_id = "second-stage".into();
    host.journals
        .borrow_mut()
        .insert("other".into(), (second, source, target));
    let state = Coordinator::default();
    let recover = || run(crate::recovery::recover(&state, &NoOwners, &host));
    assert_eq!(recover(), Err(Error::Stale));
    assert_eq!(host.journal_reads.get(), 2);
    assert!(host.journals.borrow().contains_key("other"));
    assert!(host.journals.borrow().contains_key("note"));
    assert!(!host.reservation.reserved.get());
    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
    let files = host.files.borrow().clone();
    assert_eq!(recover(), Ok(true));
    assert_eq!(*host.files.borrow(), files);
    assert!(host.journals.borrow().is_empty());
    assert!(!host.reservation.reserved.get());
}

#[test]
fn excluded_and_canceled_replays_release_the_reservation_and_preserve_the_intent() {
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);
    let state = Coordinator::default();
    host.excluded.set(Some("note.md"));
    assert_eq!(
        run(crate::recovery::recover(&state, &NoOwners, &host)),
        Ok(false)
    );
    assert!(!host.reservation.reserved.get());

    assert!(state.recovery_pending("note"));
    // Cancel the future after it has loaded the ciphertext and before it owns the path.
    host.excluded.set(None);
    let file_lock = run(state
        .request(
            coordinator::Resources {
                entries: vec![],
                paths: vec!["note.md".into()],
            },
            None,
        )
        .resolve(&NoOwners))
    .unwrap();
    let mut recovery = Box::pin(crate::recovery::recover(&state, &NoOwners, &host));
    assert!(recovery.as_mut().now_or_never().is_none());
    assert!(host.reservation.reserved.get());
    drop(recovery);
    assert!(!host.reservation.reserved.get());
    assert!(host.journals.borrow().contains_key("note"));
    assert_eq!(host.files.borrow()["note.md"], torn);
    assert!(state.recovery_pending("note"));
    drop(file_lock);
    assert_eq!(
        run(crate::recovery::recover(&state, &NoOwners, &host)),
        Ok(true)
    );
    assert!(!state.recovery_pending("note"));
    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
}

#[test]
fn a_journal_key_mismatch_preserves_the_file_and_both_entries() {
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);
    let intent = host.journals.borrow_mut().remove("note").unwrap();
    host.journals.borrow_mut().insert("other".into(), intent);
    let before = host.logged();
    let state = Coordinator::default();
    assert!(matches!(
        run(crate::recovery::recover(&state, &NoOwners, &host)),
        Err(Error::Invalid(_))
    ));
    assert_eq!(host.logged(), before);
    assert_eq!(host.files.borrow()["note.md"], torn);
    assert!(host.journals.borrow().contains_key("other"));
    assert!(!host.reservation.reserved.get());
}

#[test]
fn recovery_discards_a_journal_removed_while_waiting_for_the_path() {
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);
    let state = Coordinator::default();
    let writer = run(state
        .request(
            coordinator::Resources {
                entries: vec![],
                paths: vec!["note.md".into()],
            },
            None,
        )
        .resolve(&NoOwners))
    .unwrap();
    let reads = host.journal_reads.get();
    let mut recovery = std::pin::pin!(crate::recovery::recover(&state, &NoOwners, &host));
    assert!(recovery.as_mut().now_or_never().is_none());
    assert_eq!(host.journal_reads.get(), reads + 1);
    run(host.remove_journal("note")).unwrap();
    drop(writer);
    assert!(run(recovery).unwrap());
    assert_eq!(host.journal_reads.get(), reads + 2);
    assert_eq!(host.files.borrow()["note.md"], torn);
    assert_eq!(host.files.borrow().len(), 1);
}

#[test]
fn replay_never_substitutes_cached_bytes_for_a_present_journal_envelope() {
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);
    let wrong = run(host.cipher.encrypt_blob(&b"other".to_vec(), "remote")).unwrap();
    let correct = host
        .journals
        .borrow_mut()
        .get_mut("note")
        .unwrap()
        .2
        .replace(wrong.clone())
        .unwrap();
    host.cached
        .borrow_mut()
        .insert("remote".into(), correct.clone());
    let state = Coordinator::default();
    let recover = || run(crate::recovery::recover(&state, &NoOwners, &host));
    let before = host.logged();
    assert_eq!(
        recover(),
        Err(Error::Invalid(
            "Interrupted write has an invalid content hash.".into()
        ))
    );
    assert_eq!(host.files.borrow()["note.md"], torn);
    assert_eq!(host.logged(), before);
    assert_eq!(host.cached.borrow()["remote"], correct);
    host.journals.borrow_mut().get_mut("note").unwrap().2 = Some(correct);
    host.cached.borrow_mut().insert("remote".into(), wrong);
    assert!(recover().unwrap());
    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
    assert!(host.journals.borrow().is_empty());
}

#[test]
fn corrupted_target_keeps_the_partial_file_and_journal() {
    for (path, message) in [
        ("note.md", "Cannot recover download: content hash mismatch."),
        (
            "picture.bin",
            "Interrupted write has an invalid content hash.",
        ),
    ] {
        let host = Fake::new(&[]);
        let torn = REMOTE.as_bytes()[..7].to_vec();
        *host.torn.borrow_mut() = Some(torn.clone());
        assert_eq!(
            install_at(&host, path, false),
            Err(Error::Invalid("interrupted write".into()))
        );
        {
            let mut entries = host.journals.borrow_mut();
            let (intent, _, target) = entries.get_mut("note").unwrap();
            let Intent::Download(intent) = intent else {
                panic!("expected download")
            };
            // Text downloads can reference the cached blob instead of embedding it.
            if path.ends_with(".md") {
                host.cached
                    .borrow_mut()
                    .insert(intent.target.blob_id.clone(), target.take().unwrap());
            }
            intent.target.hash = sha256(b"different");
        }
        let before = host.logged();
        let result = run(crate::recovery::recover(
            &Coordinator::default(),
            &NoOwners,
            &host,
        ));
        assert_eq!(result, Err(Error::Invalid(message.into())));
        assert_eq!(host.files.borrow().len(), 1);
        assert_eq!(host.files.borrow()[path], torn);
        assert!(host.journals.borrow().contains_key("note"));
        assert_eq!(host.logged(), before);
    }
}

#[test]
fn binary_replay_survives_another_interruption_or_an_independent_save() {
    let path = "picture.bin";
    for saved in [None, Some(vec![0, 255, 1])] {
        let host = Fake::new(&[(path, BASE)]);
        *host.torn.borrow_mut() = Some(REMOTE.as_bytes()[..7].to_vec());
        assert_eq!(
            install_at(&host, path, true),
            Err(Error::Invalid("interrupted write".into()))
        );
        *host.competing_create.borrow_mut() = Some(
            saved
                .clone()
                .ok_or_else(|| Error::Invalid("lost power".into())),
        );
        let state = Coordinator::default();
        let recover = || run(crate::recovery::recover(&state, &NoOwners, &host));
        assert!(recover().is_err());
        assert!(host.journals.borrow().contains_key("note"));
        recover().unwrap();
        assert_eq!(
            host.files.borrow()[path],
            saved.as_deref().unwrap_or(REMOTE.as_bytes())
        );
        assert!(host.journals.borrow().is_empty());
    }
}

#[test]
fn recovery_finishes_a_torn_download_from_its_journal() {
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);

    let done = run(crate::recovery::recover(
        &Coordinator::default(),
        &NoOwners,
        &host,
    ))
    .unwrap();

    assert!(done);
    assert_eq!(host.text("note.md").as_deref(), Some(REMOTE));
    // Even a matching prefix can be an independent edit, so it is kept.
    let copy = "note.sync-conflict-20260102-030405.md";
    assert_eq!(host.files.borrow()[copy], torn);
    let replay: Vec<String> = host.logged().into_iter().skip(2).collect();
    assert_eq!(replay.len(), 6);
    assert!(replay[0].starts_with(&format!("create {copy} as ")));
    assert_eq!(
        replay[1..],
        [
            format!("conflict {copy}"),
            "replace note.md".into(),
            "store upsert".into(),
            "discard id-2".into(),
            "forget note".into(),
        ]
    );
    assert!(host.journals.borrow().is_empty());
    let state: Value = host.note_state();
    assert_eq!(state["remote"]["revision"], 3);
    assert_eq!(state["local"]["path"], "note.md");
    assert!(state["dirty"].is_null());
}

#[test]
fn recovery_keeps_an_edit_saved_over_a_torn_download() {
    let host = Fake::new(&[("note.md", BASE)]);
    tear_download(&host, 7);
    let edit = "independent edit\n";
    host.files
        .borrow_mut()
        .insert("note.md".into(), edit.as_bytes().to_vec());
    host.log.borrow_mut().clear();

    assert!(
        run(crate::recovery::recover(
            &Coordinator::default(),
            &NoOwners,
            &host
        ))
        .unwrap()
    );

    assert_eq!(host.text("note.md").as_deref(), Some(edit));
    assert_eq!(host.files.borrow().len(), 1, "no recovery copy");
    assert!(host.journals.borrow().is_empty());
    assert!(
        !host
            .logged()
            .iter()
            .any(|event| event.starts_with("replace"))
    );
}

mod interrupted_merge;

#[test]
fn hash_and_capture_charge_the_existing_reservation_before_reading() {
    let mut host = Fake::new(&[]);
    let size = 1024;
    host.files
        .borrow_mut()
        .insert("large.bin".into(), vec![0; size]);
    host.reservation.reject_reservation = true;
    let files = Files {
        host: &host,
        reservation: host.reservation.clone(),
    };
    let denied = |bytes| Error::Invalid(format!("reservation denied: {bytes}"));
    assert_eq!(run(files.read_hash("large.bin")), Err(denied(8 * size)));
    assert_eq!(
        run(capture_source(&files, None, "large.bin", "expected", false)).err(),
        Some(denied(8 * size))
    );
}

#[test]
fn merge_commit_rechecks_the_attachment_between_store_writes() {
    struct Store<'a> {
        check: crate::execution::coordinator::Check<'a, Error>,
        writes: &'a Cell<usize>,
    }
    impl WriteGuard<Error> for Store<'_> {
        fn write_check(&self) -> crate::execution::coordinator::Check<'_, Error> {
            self.check
        }
        fn invalid(message: &str) -> Error {
            Error::Invalid(message.into())
        }
    }
    impl EntryWrites<Error> for Store<'_> {
        async fn run(&self, op: Op) -> Result<(), Error> {
            assert!(matches!(op, Op::ApplyRemote(_)));
            self.writes.set(self.writes.get() + 1);
            Ok(())
        }
    }
    let writes = Cell::new(0);
    let store = Store {
        writes: &writes,
        check: &|_| {
            if writes.get() == 0 {
                Ok(())
            } else {
                Err(Error::Stale)
            }
        },
    };
    assert_eq!(
        run(commit_merge(&store, &merge_intent())),
        Err(Error::Stale)
    );
    assert_eq!(writes.get(), 1);
}

#[test]
fn legacy_journal_cannot_overwrite_a_v3_file_or_discard_recovery_data() {
    const ID: &str = "00000000-0000-4000-8000-00000000000b";
    let host = Fake::new(&[("note.md", BASE)]);
    let torn = tear_download(&host, 7);
    let (mut intent, source, target) = host.journals.borrow_mut().remove("note").unwrap();
    let Intent::Download(download) = &mut intent else {
        panic!()
    };
    download.entry_id = ID.into();
    host.journals
        .borrow_mut()
        .insert(ID.into(), (intent, source, target));
    sync_vault_store::fixture::apply(
        &host.tables,
        json!({"upsert":{"entry":{
            "entryId":ID,"path":"note.md","revision":2,"blobId":null,
            "hash":sha256(BASE.as_bytes()),"deleted":false,"updatedAt":2,
            "v3":{"metadataKeyVersion":1,"contentKeyVersion":1,"length":BASE.len(),
               "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-00000000000c"}}
        }}}),
    )
    .unwrap();
    host.log.borrow_mut().clear();
    let before = host.tables.get(ID);
    let result = run(crate::recovery::recover(
        &Coordinator::default(),
        &NoOwners,
        &host,
    ));
    assert!(matches!(result, Err(Error::Invalid(ref error)) if error.contains("v3")));
    assert_eq!(host.files.borrow()["note.md"], torn);
    assert_eq!(host.tables.get(ID), before);
    assert!(host.journals.borrow().contains_key(ID));
    assert!(host.logged().is_empty());
}
