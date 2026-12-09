//! Durable write journals on host primitives. The recovery decisions above
//! choose what to do. This module reads and writes the journal, the vault and
//! the store to carry them out. File bytes stay in host buffers.

use std::cell::RefCell;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sync_platform::{Bytes, Crypto};

use super::{
    CopyIo, Destination, DownloadIo, Header, Install, JournalStore, JournalWrite, MergeIo,
    PathKind, Repair, Replay, Snapshot, install, interrupted, save_copy,
};
use crate::{
    Operation, crypto,
    mutation::{Context, Row, Update, Writer},
    pull::Metadata,
    rules::{self, LocalTime},
    store::{EntryRow, Mutation, Op, Query, Reconcile, RemoteRow},
};

/// Host primitives for journals, vault writes and the entry store.
#[allow(async_fn_in_trait)]
pub trait Host: sync_platform::VaultContent {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    /// Revalidate the attachment and rules immediately before each mutation.
    /// A failed replay leaves the journal available to the next attachment.
    fn for_write(&self) -> Result<&Self, Self::Error>;
    fn invalid(message: &str) -> Self::Error;
    /// The files at `paths` changed while recovery read or wrote them.
    fn changed(&self, paths: Vec<String>) -> Self::Error;
    fn is_changed(&self, error: &Self::Error) -> bool;
    fn cipher(&self) -> &crypto::Cipher<Self::Crypto>;
    fn local_time(&self, timestamp: f64) -> Result<LocalTime, Self::Error>;

    async fn reserve_exclusive(&self) -> Result<Self::Reservation, Self::Error>;

    /// `None` when nothing exists at `path`. Hosts without folders report files.
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, Self::Error>;
    /// Hosts that cannot tell folders from files report `true`.
    async fn folder(&self, path: &str) -> Result<bool, Self::Error>;
    /// Hashes and encrypts a large file while streaming it, where the host can.
    async fn seal_file(
        &self,
        path: &str,
        size: f64,
        blob_id: &str,
        reservation: &Self::Reservation,
    ) -> Result<Option<(String, Self::Bytes)>, Self::Error>;

    /// Creates `path` only if nothing exists there, staged under `operation`.
    async fn write_if_absent(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
    ) -> Result<bool, Self::Error>;
    /// Whether `write_if_absent` is atomic.
    fn creates_atomically(&self) -> bool;
    async fn replace_if_unchanged(
        &self,
        path: &str,
        expected: &Self::Bytes,
        bytes: &Self::Bytes,
    ) -> Result<bool, Self::Error>;
    async fn write(&self, path: &str, bytes: &Self::Bytes) -> Result<(), Self::Error>;
    async fn rename(&self, from: &str, to: &str) -> Result<(), Self::Error>;
    async fn discard_staged(&self, operation: &str) -> Result<(), Self::Error>;
    async fn restore_files(&self) -> Result<(), Self::Error>;
    /// Selection, remote path rules and host exclusions.
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;

    async fn journal_ids(&self) -> Result<Vec<String>, Self::Error>;
    async fn journal(&self, id: &str) -> Result<Option<Stored<Self::Bytes>>, Self::Error>;
    async fn put_journal(&self, journal: &Stored<Self::Bytes>) -> Result<(), Self::Error>;
    async fn remove_journal(&self, id: &str) -> Result<(), Self::Error>;
    async fn cached(
        &self,
        blob_id: &str,
    ) -> Result<Option<(Option<String>, Self::Bytes)>, Self::Error>;
    async fn cache(
        &self,
        blob_id: &str,
        hash: &str,
        bytes: &Self::Bytes,
        entry_id: &str,
    ) -> Result<(), Self::Error>;
    async fn run(&self, op: Op) -> Result<(), Self::Error>;
    async fn query<T: serde::de::DeserializeOwned>(&self, query: Query) -> Result<T, Self::Error>;

    fn conflict(&self, event: &Conflict<'_>) -> Result<(), Self::Error>;
    fn queued(&self) -> Result<(), Self::Error>;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conflict<'a> {
    pub entry_id: &'a str,
    pub op: Operation,
    pub reason: &'static str,
    pub original_path: &'a str,
    pub conflict_path: &'a str,
}

/// A journal as stored. Download ciphertext stays in host buffers because
/// stores may hold it as binary.
pub struct Stored<B> {
    pub intent: Intent,
    pub source: Option<B>,
    pub target: Option<B>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(untagged)]
pub enum Intent {
    Download(DownloadIntent),
    Merge(MergeIntent),
}

impl Intent {
    pub fn entry_id(&self) -> &str {
        match self {
            Self::Download(intent) => &intent.entry_id,
            Self::Merge(intent) => &intent.entry_id,
        }
    }
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Blob {
    pub blob_id: String,
    pub hash: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Displaced {
    pub path: String,
    pub restore_previous: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct DownloadIntent {
    /// Always "download". Tells the untagged journal kinds apart.
    pub kind: DownloadKind,
    pub entry_id: String,
    pub path: String,
    /// Physical spelling when a shared directory keeps its local name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    pub revision: u64,
    pub remote_updated_at: f64,
    pub journal_id: String,
    pub created_at: f64,
    pub source: Option<Blob>,
    pub target: Blob,
    pub pending_mutation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub displaced: Option<Displaced>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
pub enum DownloadKind {
    Download,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Staged {
    pub source_blob_id: String,
    pub source_ciphertext: String,
    pub merged_ciphertext: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergeMutation {
    pub entry_id: String,
    pub mutation_id: String,
    pub base_revision: u64,
    pub base_blob_id: String,
    pub base_hash: String,
    pub blob_id: String,
    pub hash: String,
    pub created_at: f64,
    pub encrypted_metadata: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// Durable until the merged file and its rebased upload are both committed.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct MergeIntent {
    pub entry_id: String,
    pub path: String,
    pub source_hash: String,
    pub source_mutation_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub installed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_source: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub staged: Option<Staged>,
    pub remote_updated_at: f64,
    pub mutation: MergeMutation,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl MergeIntent {
    /// The remote state the merge applies on top of.
    fn base(&self) -> Row {
        Row {
            entry_id: self.entry_id.clone(),
            path: Some(self.path.clone()),
            revision: Some(self.mutation.base_revision),
            deleted: false,
            blob_id: Some(self.mutation.base_blob_id.clone()),
            hash: Some(self.mutation.base_hash.clone()),
            updated_at: self.remote_updated_at,
            local_mtime: None,
            local_size: None,
        }
    }
}

fn cipher_error<H: Host>(error: crypto::Error<H::Error>) -> H::Error {
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => H::invalid(&message),
    }
}

/// Windows over host buffers for the partial-write check.
struct View<'a, B>(&'a B);
impl<B: Bytes> super::Bytes for View<'_, B> {
    fn size(&self) -> usize {
        self.0.len()
    }
    fn read(&self, offset: usize, dest: &mut [u8]) {
        self.0.read(offset, dest)
    }
}

fn utf8<B: Bytes>(bytes: &B) -> bool {
    std::str::from_utf8(&bytes.to_vec()).is_ok()
}

fn remote(row: &Row) -> RemoteRow {
    RemoteRow {
        entry_id: row.entry_id.clone(),
        path: row.path.clone(),
        revision: row.revision.unwrap_or_default(),
        blob_id: row.blob_id.clone(),
        hash: row.hash.clone(),
        deleted: row.deleted,
        updated_at: row.updated_at,
    }
}

fn update<H: Host>(update: Update) -> Result<Reconcile, H::Error> {
    serde_json::to_value(update)
        .and_then(serde_json::from_value)
        .map_err(|_| H::invalid("Invalid sync update"))
}

fn json<H: Host, T: serde::de::DeserializeOwned>(value: Value) -> Result<T, H::Error> {
    serde_json::from_value(value).map_err(|e| H::invalid(&format!("Invalid write journal: {e}")))
}

/// JavaScript's `JSON.stringify` for the integral timestamps journals record.
fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        format!("{}", value as i64)
    } else {
        serde_json::to_string(&value).unwrap_or_default()
    }
}

/// File access shared by installs and replays.
pub struct Files<'a, H: Host> {
    pub host: &'a H,
    pub reservation: H::Reservation,
}

impl<H: Host> Files<'_, H> {
    async fn read_existing<T>(
        &self,
        path: &str,
        read: impl AsyncFnOnce(f64) -> Result<T, H::Error>,
    ) -> Result<Option<T>, H::Error> {
        if self.host.kind(path).await? != Some(PathKind::File) {
            return Ok(None);
        }
        let result = async { read(self.host.size(path).await?).await }.await;
        match result {
            Ok(value) => Ok(Some(value)),
            Err(_) if self.host.kind(path).await? != Some(PathKind::File) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// The bytes and hash of a regular file, charging its working memory.
    pub async fn read_file(&self, path: &str) -> Result<Option<(String, H::Bytes)>, H::Error> {
        self.read_existing(path, async |size| {
            let bytes = self
                .host
                .read_for_merge(path, size, &self.reservation)
                .await?;
            self.host.hash(bytes).await
        })
        .await
    }

    pub async fn read_hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.read_existing(path, async |size| {
            self.host.hash_file(path, size, &self.reservation).await
        })
        .await
    }

    async fn verified(
        &self,
        ciphertext: &H::Bytes,
        blob_id: &str,
        hash: &str,
        error: &str,
    ) -> Result<H::Bytes, H::Error> {
        let plaintext = self
            .host
            .cipher()
            .decrypt_blob(ciphertext, blob_id)
            .await
            .map_err(cipher_error::<H>)?;
        let (actual, bytes) = self.host.hash(plaintext).await?;
        if actual != hash {
            return Err(H::invalid(error));
        }
        Ok(bytes)
    }

    /// Staged ciphertext from a journal, authenticated and verified.
    pub async fn read_staged(
        &self,
        ciphertext: &H::Bytes,
        blob_id: &str,
        hash: &str,
    ) -> Result<H::Bytes, H::Error> {
        self.verified(
            ciphertext,
            blob_id,
            hash,
            "Interrupted write has an invalid content hash.",
        )
        .await
    }

    async fn read_base64(
        &self,
        ciphertext: &str,
        blob_id: &str,
        hash: &str,
    ) -> Result<H::Bytes, H::Error> {
        let bytes = STANDARD
            .decode(ciphertext)
            .map_err(|_| H::invalid("Interrupted write has invalid ciphertext."))?;
        self.read_staged(&H::Bytes::from_vec(bytes), blob_id, hash)
            .await
    }

    /// A recovery copy of `bytes` beside `path`. Retries stage the same write.
    async fn copy(
        &self,
        entry_id: &str,
        path: &str,
        timestamp: f64,
        (hash, bytes): (&str, &H::Bytes),
    ) -> Result<Copy<'_, H>, H::Error> {
        let identity = format!(
            "[{},{},{},{}]",
            serde_json::to_string(entry_id).unwrap_or_default(),
            serde_json::to_string(path).unwrap_or_default(),
            number(timestamp),
            serde_json::to_string(hash).unwrap_or_default(),
        );
        let (operation, _) = self
            .host
            .hash(H::Bytes::from_vec(identity.into_bytes()))
            .await?;
        Ok(Copy {
            files: Files {
                host: self.host,
                reservation: self.reservation.clone(),
            },
            entry_id: entry_id.into(),
            path: path.into(),
            timestamp,
            hash: hash.into(),
            bytes: bytes.clone(),
            operation,
        })
    }
}

struct Copy<'a, H: Host> {
    files: Files<'a, H>,
    entry_id: String,
    path: String,
    timestamp: f64,
    hash: String,
    bytes: H::Bytes,
    operation: String,
}

impl<H: Host> CopyIo for Copy<'_, H> {
    type Error = H::Error;
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, H::Error> {
        self.files.host.kind(path).await
    }
    async fn folder(&self, path: &str) -> Result<bool, H::Error> {
        self.files.host.folder(path).await
    }
    async fn file_hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.files.read_hash(path).await
    }
    async fn write_copy(&self, path: &str) -> Result<bool, H::Error> {
        self.files
            .host
            .for_write()?
            .write_if_absent(path, &self.bytes, &self.operation)
            .await
    }
    async fn discard_copy(&self) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .discard_staged(&self.operation)
            .await
    }
    fn saved(&self, path: &str) -> Result<(), H::Error> {
        self.files.host.conflict(&Conflict {
            entry_id: &self.entry_id,
            op: Operation::Upsert,
            reason: "local_pending_mutation",
            original_path: &self.path,
            conflict_path: path,
        })
    }
}

impl<H: Host> Copy<'_, H> {
    async fn save(&self) -> Result<bool, H::Error> {
        let at = self.files.host.local_time(self.timestamp)?;
        save_copy(self, &self.path, at, &self.hash).await
    }
}

async fn save_merge<H: Host>(
    host: &H,
    intent: &MergeIntent,
    installed: bool,
) -> Result<(), H::Error> {
    let mut intent = intent.clone();
    intent.installed = installed.then_some(true);
    host.for_write()?
        .put_journal(&Stored {
            intent: Intent::Merge(intent),
            source: None,
            target: None,
        })
        .await
}

/// A rejected write may have changed the file. Only cancel the journal when
/// storage confirms that the comparison failed before it wrote anything.
pub async fn replace_text<H: Host>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    bytes: &H::Bytes,
    transfer: &H::Transfer,
    intent: Option<&MergeIntent>,
) -> Result<(), H::Error> {
    if let Some(intent) = intent {
        save_merge(host, intent, false).await?;
    }
    host.begin(transfer, "write").await?;
    let installed = async {
        host.for_write()?
            .replace_if_unchanged(path, source, bytes)
            .await
    }
    .await;
    host.end(transfer, "write", matches!(installed, Ok(true)));
    if !installed? {
        if let Some(intent) = intent {
            host.for_write()?.remove_journal(&intent.entry_id).await?;
        }
        return Err(host.changed(vec![path.into()]));
    }
    if let Some(intent) = intent {
        save_merge(host, intent, true).await?;
    }
    Ok(())
}

pub async fn preserve_merge<H: Host>(
    host: &H,
    reservation: H::Reservation,
    intent: &MergeIntent,
    bytes: H::Bytes,
) -> Result<bool, H::Error> {
    save_merge(host, intent, false).await?;
    let hash = &intent.mutation.hash;
    let replay = MergeReplay::new(
        host,
        reservation,
        intent.clone(),
        Some((hash.clone(), bytes)),
    );
    let base = replay.base.clone();
    super::preserve(&Replaying::Merge(replay), &base, &intent.path, hash).await
}

/// Records a merge as installed locally and rebased for upload.
pub async fn commit_merge<H: Host>(host: &H, intent: &MergeIntent) -> Result<(), H::Error> {
    let m = &intent.mutation;
    host.for_write()?
        .run(Op::ApplyRemote(remote(&intent.base())))
        .await?;
    let mutation = Mutation {
        mutation_id: m.mutation_id.clone(),
        entry_id: intent.entry_id.clone(),
        op: Operation::Upsert,
        status: None,
        blocked_reason: None,
        blocked_encrypted_size_bytes: None,
        blocked_max_file_size_bytes: None,
        base_revision: m.base_revision,
        base_blob_id: Some(m.base_blob_id.clone()),
        base_hash: Some(m.base_hash.clone()),
        blob_id: Some(m.blob_id.clone()),
        hash: Some(m.hash.clone()),
        encrypted_metadata: m.encrypted_metadata.clone(),
        created_at: m.created_at,
    };
    host.for_write()?
        .run(Op::MarkDirty {
            mutation,
            require_base_blob: true,
        })
        .await?;
    host.for_write()?
        .run(Op::ApplyLocal(Row {
            entry_id: intent.entry_id.clone(),
            path: Some(intent.path.clone()),
            revision: None,
            deleted: false,
            blob_id: Some(m.blob_id.clone()),
            hash: Some(m.hash.clone()),
            updated_at: m.created_at,
            local_mtime: None,
            local_size: None,
        }))
        .await
}

/// A pulled file to install through a journal.
pub struct Download<'a, B, T> {
    pub plan: &'a Value,
    pub bytes: &'a B,
    pub transfer: &'a T,
    pub ciphertext: Option<&'a B>,
}

pub struct InstallPlan<'a, B> {
    pub expected: Option<&'a str>,
    pub pending: Option<&'a str>,
    /// Rust decided the replaced file is auto-merge text.
    pub text: bool,
    /// The local text a clean merge matched.
    pub merge_source: Option<&'a B>,
    pub local_path: Option<&'a str>,
}

struct Target<'a, H: Host> {
    host: &'a H,
    files: Files<'a, H>,
    path: &'a str,
    bytes: &'a H::Bytes,
    compare: Option<H::Bytes>,
    journal: &'a str,
    entry_id: &'a str,
}

impl<H: Host> Destination for Target<'_, H> {
    type Error = H::Error;
    async fn replace(&self) -> Result<bool, H::Error> {
        let compare = self
            .compare
            .as_ref()
            .ok_or_else(|| H::invalid("Missing comparison source."))?;
        self.host
            .for_write()?
            .replace_if_unchanged(self.path, compare, self.bytes)
            .await
    }
    async fn create(&self) -> Result<bool, H::Error> {
        self.host
            .for_write()?
            .write_if_absent(self.path, self.bytes, self.journal)
            .await
    }
    async fn unchanged(&self, expected: Option<&str>) -> Result<bool, H::Error> {
        match self.files.read_hash(self.path).await {
            Ok(hash) => Ok(hash.as_deref() == expected),
            Err(error) if self.host.is_changed(&error) => Ok(false),
            Err(error) => Err(error),
        }
    }
    async fn write(&self) -> Result<(), H::Error> {
        self.host.for_write()?.write(self.path, self.bytes).await
    }
    async fn cancel(&self) -> Result<(), H::Error> {
        self.host.for_write()?.remove_journal(self.entry_id).await
    }
}

fn can_replace_text<H: Host>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    replacement: &H::Bytes,
) -> Result<bool, H::Error> {
    Ok(utf8(replacement) && host.comparable(source, path)?)
}

/// Journals a pulled file, then writes it. A crash at any point leaves a
/// journal that recovery can finish or undo.
pub async fn install_download<H: Host>(
    host: &H,
    write: Download<'_, H::Bytes, H::Transfer>,
    plan: InstallPlan<'_, H::Bytes>,
    reservation: &H::Reservation,
) -> Result<(), H::Error> {
    let files = Files {
        host,
        reservation: reservation.clone(),
    };
    let missing = || H::invalid("Cannot stage a remote write without content.");
    let p = write.plan;
    let path = p["finalPath"].as_str().ok_or_else(missing)?;
    let state = &p["state"];
    let blob_id = state["blobId"].as_str().ok_or_else(missing)?;
    let hash = p["hash"].as_str().ok_or_else(missing)?;
    let entry_id = state["entryId"].as_str().ok_or_else(missing)?;
    let (source, source_ciphertext, text) =
        capture_source(&files, p, path, plan.expected, plan.text).await?;
    if let Some(ciphertext) = write.ciphertext {
        host.retain(reservation, ciphertext.len() as f64 * 2.0)?;
    }
    let journal_id = host.uuid()?;
    let invalid = || H::invalid("Invalid pull plan");
    let intent = DownloadIntent {
        kind: DownloadKind::Download,
        entry_id: entry_id.into(),
        path: path.into(),
        local_path: plan
            .local_path
            .filter(|local| *local != path)
            .map(Into::into),
        revision: state["revision"].as_u64().ok_or_else(invalid)?,
        remote_updated_at: state["updatedAt"].as_f64().ok_or_else(invalid)?,
        journal_id: journal_id.clone(),
        created_at: host.now(),
        source,
        target: Blob {
            blob_id: blob_id.into(),
            hash: hash.into(),
        },
        pending_mutation_id: plan.pending.map(Into::into),
        displaced: None,
        extra: Map::new(),
    };
    host.for_write()?
        .put_journal(&Stored {
            intent: Intent::Download(intent),
            source: source_ciphertext,
            target: write.ciphertext.cloned(),
        })
        .await?;
    let compare = match (plan.merge_source, text) {
        (Some(source), _) => Some(source.clone()),
        (None, Some(text)) if can_replace_text(host, path, &text, write.bytes)? => Some(text),
        _ => None,
    };
    let target = Target {
        host,
        files,
        path,
        bytes: write.bytes,
        compare: compare.clone(),
        journal: &journal_id,
        entry_id,
    };
    host.begin(write.transfer, "write").await?;
    let installed = install(
        &target,
        Install {
            expected: plan.expected.map(Into::into),
            compare: compare.is_some(),
            create: host.creates_atomically(),
        },
    )
    .await;
    host.end(write.transfer, "write", matches!(installed, Ok(true)));
    if !installed? {
        return Err(host.changed(vec![path.into()]));
    }
    Ok(())
}

/// Only a conditional text replacement keeps the original plaintext alive.
async fn capture_source<H: Host>(
    files: &Files<'_, H>,
    plan: &Value,
    path: &str,
    expected: Option<&str>,
    text: bool,
) -> Result<(Option<Blob>, Option<H::Bytes>, Option<H::Bytes>), H::Error> {
    let host = files.host;
    let Some(expected) = expected else {
        return Ok((None, None, None));
    };
    let changed = || host.changed(vec![path.into()]);
    if !text {
        if !host.exists(path).await? {
            return Err(changed());
        }
        let size = host.size(path).await?;
        let blob_id = host.uuid()?;
        if let Some((hash, sealed)) = host
            .seal_file(path, size, &blob_id, &files.reservation)
            .await?
        {
            if hash != expected {
                return Err(changed());
            }
            return Ok((Some(Blob { blob_id, hash }), Some(sealed), None));
        }
    }
    let Some((hash, bytes)) = files.read_file(path).await? else {
        return Err(changed());
    };
    if hash != expected {
        return Err(changed());
    }
    let kept = text.then(|| bytes.clone());
    let existing = &plan["existing"];
    if let Some(old) = existing["blobId"].as_str()
        && existing["hash"].as_str() == Some(&hash)
        && let Some((Some(cached), _)) = host.cached(old).await?
        && cached == hash
    {
        return Ok((
            Some(Blob {
                blob_id: old.into(),
                hash,
            }),
            None,
            kept,
        ));
    }
    let blob_id = host.uuid()?;
    host.retain(&files.reservation, bytes.len() as f64 * 4.0)?;
    let sealed = host
        .cipher()
        .encrypt_blob(&bytes, &blob_id)
        .await
        .map_err(cipher_error::<H>)?;
    Ok((Some(Blob { blob_id, hash }), Some(sealed), kept))
}

/// Replays one journal. The variant matches the journal kind.
pub enum Replaying<'a, H: Host> {
    Download(DownloadReplay<'a, H>),
    Merge(MergeReplay<'a, H>),
}

pub struct DownloadReplay<'a, H: Host> {
    files: Files<'a, H>,
    stored: RefCell<Stored<H::Bytes>>,
    base: Row,
    pending: Option<String>,
    disk: RefCell<Option<(String, H::Bytes)>>,
    replacement: RefCell<Option<H::Bytes>>,
}

pub struct MergeReplay<'a, H: Host> {
    files: Files<'a, H>,
    intent: MergeIntent,
    base: Row,
    disk: RefCell<Option<(String, H::Bytes)>>,
    merged: RefCell<Option<(String, H::Bytes)>>,
}

impl<'a, H: Host> MergeReplay<'a, H> {
    /// `prepared` is the merge pull just computed, when it has one.
    fn new(
        host: &'a H,
        reservation: H::Reservation,
        intent: MergeIntent,
        prepared: Option<(String, H::Bytes)>,
    ) -> Self {
        let base = intent.base();
        Self {
            files: Files { host, reservation },
            intent,
            base,
            disk: RefCell::new(None),
            merged: RefCell::new(prepared),
        }
    }

    async fn read_merged(&self) -> Result<(String, H::Bytes), H::Error> {
        if let Some(merged) = self.merged.borrow().clone() {
            return Ok(merged);
        }
        let staged = self
            .intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let m = &self.intent.mutation;
        let bytes = self
            .files
            .read_base64(&staged.merged_ciphertext, &m.blob_id, &m.hash)
            .await?;
        let merged = (m.hash.clone(), bytes);
        *self.merged.borrow_mut() = Some(merged.clone());
        Ok(merged)
    }
}

impl<'a, H: Host> Replaying<'a, H> {
    fn files(&self) -> &Files<'a, H> {
        match self {
            Self::Download(replay) => &replay.files,
            Self::Merge(replay) => &replay.files,
        }
    }
    fn host(&self) -> &'a H {
        self.files().host
    }
    fn base(&self) -> &Row {
        match self {
            Self::Download(replay) => &replay.base,
            Self::Merge(replay) => &replay.base,
        }
    }
    fn download(&self) -> Result<&DownloadReplay<'a, H>, H::Error> {
        match self {
            Self::Download(replay) => Ok(replay),
            Self::Merge(_) => Err(H::invalid("Expected a download journal")),
        }
    }
    fn merge(&self) -> Result<&MergeReplay<'a, H>, H::Error> {
        match self {
            Self::Merge(replay) => Ok(replay),
            Self::Download(_) => Err(H::invalid("Expected a merge journal")),
        }
    }
    fn disk(&self) -> &RefCell<Option<(String, H::Bytes)>> {
        match self {
            Self::Download(replay) => &replay.disk,
            Self::Merge(replay) => &replay.disk,
        }
    }
    fn disk_bytes(&self) -> Result<(String, H::Bytes), H::Error> {
        self.disk()
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing original file during write recovery."))
    }
}

impl<H: Host> Writer for Replaying<'_, H> {
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::invalid(message)
    }
    fn uuid(&self) -> Result<String, H::Error> {
        self.host().uuid()
    }
    fn now(&self) -> f64 {
        self.host().now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, H::Error> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(Into::into),
        };
        self.host()
            .cipher()
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(cipher_error::<H>)
    }
}

impl<H: Host> JournalWrite for Replaying<'_, H> {
    async fn journal_excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.host().excluded(path).await
    }
    async fn save_remote(&self) -> Result<(), H::Error> {
        self.host()
            .for_write()?
            .run(Op::ApplyRemote(remote(self.base())))
            .await
    }
    async fn save_update(&self, change: Update) -> Result<(), H::Error> {
        self.host()
            .for_write()?
            .run(Op::Reconcile(vec![update::<H>(change)?]))
            .await
    }
    async fn installed(&self, path: &str) -> Result<(), H::Error> {
        let base = self.base();
        let entry = EntryRow {
            entry_id: base.entry_id.clone(),
            path: base.path.clone(),
            revision: base.revision.unwrap_or_default(),
            blob_id: base.blob_id.clone(),
            hash: base.hash.clone(),
            deleted: base.deleted,
            updated_at: base.updated_at,
            local_mtime: None,
            local_size: None,
        };
        self.host()
            .for_write()?
            .run(Op::Upsert {
                entry,
                local_path: Some(path.into()),
                with_blob: false,
            })
            .await
    }
    async fn notify(&self) -> Result<(), H::Error> {
        self.host().queued()
    }
    async fn backup(&self, path: &str) -> Result<(), H::Error> {
        let (hash, bytes) = self.disk_bytes()?;
        let (entry_id, timestamp) = match self {
            Self::Download(replay) => {
                let stored = replay.stored.borrow();
                let Intent::Download(intent) = &stored.intent else {
                    return Err(H::invalid("Expected a download journal"));
                };
                (intent.entry_id.clone(), intent.created_at)
            }
            Self::Merge(replay) => (
                replay.intent.entry_id.clone(),
                replay.intent.mutation.created_at,
            ),
        };
        let path = match self {
            Self::Download(_) => path.to_owned(),
            Self::Merge(replay) => replay.intent.path.clone(),
        };
        let copy = self
            .files()
            .copy(&entry_id, &path, timestamp, (&hash, &bytes))
            .await?;
        copy.save().await.map(drop)
    }
    async fn replace_disk(&self, path: &str) -> Result<(), H::Error> {
        let (_, disk) = self.disk_bytes()?;
        let replacement = match self {
            Self::Download(replay) => replay
                .replacement
                .borrow()
                .clone()
                .ok_or_else(|| H::invalid("Missing recovered content"))?,
            Self::Merge(replay) => replay.read_merged().await?.1,
        };
        if !self
            .host()
            .for_write()?
            .replace_if_unchanged(path, &disk, &replacement)
            .await?
        {
            return Err(self.host().changed(vec![path.into()]));
        }
        Ok(())
    }
}

impl<H: Host> DownloadReplay<'_, H> {
    fn intent(&self) -> Result<DownloadIntent, H::Error> {
        match &self.stored.borrow().intent {
            Intent::Download(intent) => Ok(intent.clone()),
            Intent::Merge(_) => Err(H::invalid("Expected a download journal")),
        }
    }

    async fn read_blob(
        &self,
        blob: &Blob,
        ciphertext: Option<H::Bytes>,
    ) -> Result<H::Bytes, H::Error> {
        let files = &self.files;
        if let Some(ciphertext) = ciphertext {
            files
                .host
                .retain(&files.reservation, ciphertext.len() as f64 * 4.0)?;
            return files
                .read_staged(&ciphertext, &blob.blob_id, &blob.hash)
                .await;
        }
        let Some((_, cached)) = files.host.cached(&blob.blob_id).await? else {
            return Err(H::invalid(
                "Cannot recover download: cached content is missing.",
            ));
        };
        files.host.retain(
            &files.reservation,
            crate::pull::payload::working_bytes(cached.len() as f64),
        )?;
        files
            .verified(
                &cached,
                &blob.blob_id,
                &blob.hash,
                "Cannot recover download: content hash mismatch.",
            )
            .await
    }
}

impl<H: Host> DownloadIo for Replaying<'_, H> {
    async fn disk(&self, path: &str) -> Result<Option<String>, H::Error> {
        let disk = self.files().read_file(path).await?;
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk().borrow_mut() = disk;
        Ok(hash)
    }
    async fn moved(&self) -> Result<bool, H::Error> {
        match self.download()?.intent()?.displaced {
            Some(displaced) => self.host().exists(&displaced.path).await,
            None => Ok(false),
        }
    }
    async fn other_owner(&self, path: &str) -> Result<bool, H::Error> {
        let owner: Option<Row> = self.host().query(Query::LocalAt(path.into())).await?;
        Ok(owner.is_some_and(|owner| owner.entry_id != self.base().entry_id))
    }
    async fn inspect(&self, path: &str, restore: bool, check: bool) -> Result<Repair, H::Error> {
        let replay = self.download()?;
        let intent = replay.intent()?;
        let (source_ct, target_ct) = {
            let stored = replay.stored.borrow();
            (stored.source.clone(), stored.target.clone())
        };
        let desired = if restore {
            intent.source.is_some()
        } else {
            true
        };
        let received = replay.read_blob(&intent.target, target_ct).await?;
        let previous = match &intent.source {
            Some(source) => replay.read_blob(source, source_ct).await?,
            None => H::Bytes::from_vec(Vec::new()),
        };
        let replacement = if restore {
            previous.clone()
        } else {
            received.clone()
        };
        *replay.replacement.borrow_mut() = Some(replacement.clone());
        let disk = replay.disk.borrow().clone();
        if check {
            let partial = disk.as_ref().is_some_and(|(_, disk)| {
                interrupted(&View(disk), &View(&previous), &View(&received))
            });
            if !partial {
                return Ok(Repair::IndependentEdit);
            }
        }
        // Decode text only after the partial-write check has ruled out an independent edit.
        let compare = match &disk {
            Some((_, disk)) if desired => can_replace_text(self.host(), path, disk, &replacement)?,
            _ => false,
        };
        Ok(if rules::auto_merge(path) && compare {
            Repair::CompareText
        } else if desired {
            Repair::Create
        } else {
            Repair::Remove
        })
    }
    async fn displace(&self, path: &str, restore: bool) -> Result<(), H::Error> {
        let replay = self.download()?;
        let host = self.host();
        let mut intent = replay.intent()?;
        let at = host.local_time(intent.created_at)?;
        let backup = rules::available_conflict_copy(path, at, &(), async |candidate: &str| {
            host.exists(candidate).await
        })
        .await?;
        intent.displaced = Some(Displaced {
            path: backup.clone(),
            restore_previous: restore,
        });
        let stored = {
            let current = replay.stored.borrow();
            Stored {
                intent: Intent::Download(intent.clone()),
                source: current.source.clone(),
                target: current.target.clone(),
            }
        };
        host.for_write()?.put_journal(&stored).await?;
        *replay.stored.borrow_mut() = stored;
        host.for_write()?.rename(path, &backup).await?;
        host.conflict(&Conflict {
            entry_id: &intent.entry_id,
            op: Operation::Upsert,
            reason: "local_pending_mutation",
            original_path: path,
            conflict_path: &backup,
        })
    }
    async fn create_disk(&self, path: &str) -> Result<(), H::Error> {
        let replay = self.download()?;
        let replacement = replay
            .replacement
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing recovered content"))?;
        let journal = replay.intent()?.journal_id;
        if !self
            .host()
            .for_write()?
            .write_if_absent(path, &replacement, &journal)
            .await?
        {
            return Err(self.host().changed(vec![path.into()]));
        }
        Ok(())
    }
    async fn discard_stage(&self) -> Result<(), H::Error> {
        let journal = self.download()?.intent()?.journal_id;
        self.host().for_write()?.discard_staged(&journal).await
    }
    async fn cache(&self) -> Result<(), H::Error> {
        let replay = self.download()?;
        let intent = replay.intent()?;
        let Some(target) = replay.stored.borrow().target.clone() else {
            return Ok(());
        };
        self.host()
            .for_write()?
            .cache(
                &intent.target.blob_id,
                &intent.target.hash,
                &target,
                &intent.entry_id,
            )
            .await
    }
    async fn clear(&self) -> Result<(), H::Error> {
        match &self.download()?.pending {
            Some(mutation) => {
                self.host()
                    .for_write()?
                    .run(Op::ClearMutation(mutation.clone()))
                    .await
            }
            None => Ok(()),
        }
    }
}

impl<H: Host> MergeIo for Replaying<'_, H> {
    async fn source(&self, path: &str) -> Result<Option<String>, H::Error> {
        let replay = self.merge()?;
        let owner: Option<Row> = self.host().query(Query::LocalAt(path.into())).await?;
        let disk = match owner {
            Some(owner) if owner.entry_id != replay.intent.entry_id => None,
            _ => replay.files.read_file(path).await?,
        };
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *replay.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn copy(&self) -> Result<bool, H::Error> {
        let replay = self.merge()?;
        let (hash, bytes) = replay.read_merged().await?;
        let intent = &replay.intent;
        let copy = replay
            .files
            .copy(
                &intent.entry_id,
                &intent.path,
                intent.mutation.created_at,
                (&hash, &bytes),
            )
            .await?;
        copy.save().await
    }
    async fn partial_merge(&self, check: bool) -> Result<bool, H::Error> {
        let replay = self.merge()?;
        let intent = &replay.intent;
        let staged = intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let files = &replay.files;
        files.host.retain(
            &files.reservation,
            (staged.source_ciphertext.len() + staged.merged_ciphertext.len()) as f64 * 4.0,
        )?;
        let (_, received) = replay.read_merged().await?;
        let disk = replay.disk.borrow().clone();
        let Some((_, disk)) = disk.filter(|_| check) else {
            return Ok(false);
        };
        if !files.host.comparable(&disk, &intent.path)? {
            return Ok(false);
        }
        let previous = files
            .read_base64(
                &staged.source_ciphertext,
                &staged.source_blob_id,
                &intent.source_hash,
            )
            .await?;
        Ok(interrupted(
            &View(&disk),
            &View(&previous),
            &View(&received),
        ))
    }
    async fn mark_installed(&self) -> Result<(), H::Error> {
        let replay = self.merge()?;
        save_merge(self.host(), &replay.intent, true).await
    }
    async fn commit_merge(&self) -> Result<(), H::Error> {
        commit_merge(self.host(), &self.merge()?.intent).await
    }
}

/// Recovery state for one store: the current journal and its exclusive reservation.
pub struct Journals<H: Host> {
    pub host: H,
    reservation: RefCell<Option<H::Reservation>>,
    current: RefCell<Option<Stored<H::Bytes>>>,
}

impl<H: Host> Journals<H> {
    pub fn new(host: H) -> Self {
        Self {
            host,
            reservation: RefCell::new(None),
            current: RefCell::new(None),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateView {
    remote: Option<RemoteView>,
    local: Option<Value>,
    dirty: Option<DirtyView>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteView {
    revision: u64,
    blob_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DirtyView {
    mutation_id: String,
    op: Operation,
    base_revision: u64,
    #[serde(default)]
    base_blob_id: Option<String>,
    hash: Option<String>,
}

/// Project metadata only. A journal can hold several complete encrypted files.
fn snapshot<H: Host>(intent: &Intent, state: Option<StateView>) -> Result<Snapshot, H::Error> {
    let remote = state.as_ref().and_then(|state| state.remote.as_ref());
    let local = state.as_ref().and_then(|state| state.local.as_ref()).map(|local| {
        serde_json::json!({ "path": local["path"], "hash": local["hash"], "deleted": local["deleted"] })
    });
    let pending = state.as_ref().and_then(|state| state.dirty.as_ref());
    let intent = match intent {
        Intent::Download(intent) => serde_json::json!({
            "kind": "download",
            "installedPath": intent.local_path.as_ref().unwrap_or(&intent.path),
            "revision": intent.revision,
            "pendingMutationId": intent.pending_mutation_id,
            "sourceHash": intent.source.as_ref().map(|source| &source.hash),
            "targetHash": intent.target.hash,
            "restorePrevious": intent.displaced.as_ref().map(|displaced| displaced.restore_previous),
        }),
        Intent::Merge(intent) => serde_json::json!({
            "kind": "merge",
            "path": intent.path,
            "revision": intent.mutation.base_revision,
            "baseBlobId": intent.mutation.base_blob_id,
            "sourceMutationId": intent.source_mutation_id,
            "sourceHash": intent.source_hash,
            "mergedHash": intent.mutation.hash,
            "installed": intent.installed.unwrap_or(false),
            "keepSource": intent.keep_source.unwrap_or(false),
            "staged": intent.staged.is_some(),
        }),
    };
    json::<H, _>(serde_json::json!({
        "remoteRevision": remote.map(|remote| remote.revision),
        "remoteBlobId": remote.and_then(|remote| remote.blob_id.clone()),
        "local": local,
        "pending": pending,
        "intent": intent,
    }))
}

impl<'a, H: Host> JournalStore for &'a Journals<H> {
    type Error = H::Error;
    type Replay = Replaying<'a, H>;

    async fn restore_files(&self) -> Result<(), H::Error> {
        self.host.for_write()?.restore_files().await
    }
    async fn intents(&self) -> Result<Vec<String>, H::Error> {
        self.host.journal_ids().await
    }
    async fn reserve(&self) -> Result<(), H::Error> {
        let reservation = self.host.reserve_exclusive().await?;
        *self.reservation.borrow_mut() = Some(reservation);
        Ok(())
    }
    fn release(&self) {
        self.current.borrow_mut().take();
        if let Some(reservation) = self.reservation.borrow_mut().take() {
            self.host.release(&reservation);
        }
    }
    async fn load(&self, id: &str) -> Result<Option<Header>, H::Error> {
        self.current.borrow_mut().take();
        let Some(stored) = self.host.journal(id).await? else {
            return Ok(None);
        };
        let header = match &stored.intent {
            Intent::Download(intent) => Header {
                path: intent.path.clone(),
                local_path: intent.local_path.clone(),
                journal_id: Some(intent.journal_id.clone()),
            },
            Intent::Merge(intent) => Header {
                path: intent.path.clone(),
                local_path: None,
                journal_id: None,
            },
        };
        *self.current.borrow_mut() = Some(stored);
        Ok(Some(header))
    }
    async fn excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.host.excluded(path).await
    }
    async fn open(&self) -> Result<Replay<Replaying<'a, H>>, H::Error> {
        let missing = || H::invalid("Missing journal reservation.");
        let reservation = self.reservation.borrow().clone().ok_or_else(missing)?;
        let stored = self.current.borrow_mut().take().ok_or_else(missing)?;
        let state: Option<StateView> = self
            .host
            .query(Query::State(stored.intent.entry_id().into()))
            .await?;
        let snapshot = snapshot::<H>(&stored.intent, state)?;
        let journals: &'a Journals<H> = self;
        let files = Files {
            host: &journals.host,
            reservation: reservation.clone(),
        };
        let (io, base) = match stored.intent.clone() {
            Intent::Download(intent) => {
                let base = Row {
                    entry_id: intent.entry_id.clone(),
                    path: Some(intent.path.clone()),
                    revision: Some(intent.revision),
                    deleted: false,
                    blob_id: Some(intent.target.blob_id.clone()),
                    hash: Some(intent.target.hash.clone()),
                    updated_at: intent.remote_updated_at,
                    local_mtime: None,
                    local_size: None,
                };
                let pending = snapshot
                    .pending
                    .as_ref()
                    .map(|pending| pending.mutation_id.clone());
                let replay = DownloadReplay {
                    files,
                    stored: RefCell::new(stored),
                    base: base.clone(),
                    pending,
                    disk: RefCell::new(None),
                    replacement: RefCell::new(None),
                };
                (Replaying::Download(replay), base)
            }
            Intent::Merge(intent) => {
                let replay = MergeReplay::new(&journals.host, reservation, intent, None);
                let base = replay.base.clone();
                (Replaying::Merge(replay), base)
            }
        };
        Ok(Replay { io, base, snapshot })
    }
    async fn discard(&self, journal: &str) -> Result<(), H::Error> {
        self.host.for_write()?.discard_staged(journal).await
    }
    async fn remove(&self, id: &str) -> Result<(), H::Error> {
        self.host.for_write()?.remove_journal(id).await
    }
}

#[cfg(test)]
mod tests;
