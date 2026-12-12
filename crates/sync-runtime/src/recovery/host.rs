//! Durable write journals on host primitives. The recovery decisions above
//! choose what to do. This module reads and writes the journal, the vault and
//! the store to carry them out. File bytes stay in host buffers.

use std::cell::RefCell;

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sync_platform::{Bytes, Crypto};

use super::{
    CopyIo, Destination, DownloadIo, Install, JournalWrite, MergeIo, PathKind, Repair, install,
    interrupted, replay_download, replay_merge, save_copy,
};
use crate::{
    Operation, crypto,
    mutation::Metadata,
    mutation::{Context, Row, Update, Writer},
    rules::{self, LocalTime},
    store::{EntryRow, Mutation, Op, Query, Reconcile, RemoteRow},
};

mod ports;
pub use ports::*;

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

fn cipher_error<H: BlobIo>(error: crypto::Error<H::Error>) -> H::Error {
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => H::invalid(&message),
    }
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

/// JavaScript's `JSON.stringify` for the integral timestamps journals record.
fn number(value: f64) -> String {
    if value.fract() == 0.0 && value.abs() < 9_007_199_254_740_992.0 {
        format!("{}", value as i64)
    } else {
        serde_json::to_string(&value).unwrap_or_default()
    }
}

/// File access shared by installs and replays.
pub(super) struct Files<'a, H: sync_platform::Content> {
    pub(super) host: &'a H,
    pub(super) reservation: H::Reservation,
}

impl<H: FileIo> Files<'_, H> {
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
    async fn read_file(&self, path: &str) -> Result<Option<(String, H::Bytes)>, H::Error> {
        self.read_existing(path, async |size| {
            self.host.verified_read(path, size, &self.reservation).await
        })
        .await
    }

    async fn read_hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        Ok(self.read_file(path).await?.map(|(hash, _)| hash))
    }
}
impl<H: BlobIo> Files<'_, H> {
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
    async fn read_staged(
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
}
impl<H: FileIo> Files<'_, H> {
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

struct Copy<'a, H: FileIo> {
    files: Files<'a, H>,
    entry_id: String,
    path: String,
    timestamp: f64,
    hash: String,
    bytes: H::Bytes,
    operation: String,
}

impl<H: FileIo> CopyIo for Copy<'_, H> {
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

impl<H: FileIo> Copy<'_, H> {
    async fn save(&self) -> Result<bool, H::Error> {
        let at = self.files.host.local_time(self.timestamp)?;
        save_copy(self, &self.path, at, &self.hash).await
    }
}

async fn save_merge<E, B>(
    host: &impl JournalIo<E, B>,
    intent: &MergeIntent,
    installed: bool,
) -> Result<(), E> {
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

/// Revalidate after reading the comparison bytes, immediately before the host
/// can change the file. A declined comparison leaves the live bytes intact.
async fn replace<H: FileIo>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    replacement: &H::Bytes,
) -> Result<bool, H::Error> {
    host.for_write()?
        .replace_if_unchanged(path, source, replacement)
        .await
}

/// A rejected write may have changed the file. Only cancel the journal when
/// storage confirms that the comparison failed before it wrote anything.
pub(crate) async fn replace_text<H: FileIo + JournalIo<H::Error, H::Bytes>>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    bytes: &H::Bytes,
    transfer: &H::Transfer,
    intent: Option<&MergeIntent>,
) -> Result<bool, H::Error> {
    if let Some(intent) = intent {
        save_merge(host, intent, false).await?;
    }
    host.begin(transfer, "write").await?;
    let installed = replace(host, path, source, bytes).await;
    if !host.finish_stage(transfer, "write", installed, |written| *written)? {
        if let Some(intent) = intent {
            host.for_write()?.remove_journal(&intent.entry_id).await?;
        }
        return Ok(false);
    }
    if let Some(intent) = intent {
        save_merge(host, intent, true).await?;
    }
    Ok(true)
}

pub(crate) async fn preserve_merge<H: Host>(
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
    let source = replay.source(&intent.path).await?;
    super::preserve(&replay, &replay.base, &intent.path, hash, source).await
}

/// Records a merge as installed locally and rebased for upload.
pub(crate) async fn commit_merge<E>(
    host: &impl EntryWrites<E>,
    intent: &MergeIntent,
) -> Result<(), E> {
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

/// Verified remote content to use as the new revision or merge base.
pub(crate) struct DownloadRevision {
    pub entry_id: String,
    pub revision: u64,
    pub updated_at: f64,
    pub blob: Blob,
}

/// A pulled file to install through a journal.
pub(crate) struct Download<'a, B, T> {
    pub revision: &'a DownloadRevision,
    pub path: &'a str,
    pub previous: Option<&'a Blob>,
    pub bytes: &'a B,
    pub transfer: &'a T,
    pub ciphertext: Option<&'a B>,
}

pub(crate) struct InstallPlan<'a, B> {
    pub expected: Option<&'a str>,
    pub pending: Option<&'a str>,
    /// Rust decided the replaced file is auto-merge text.
    pub text: bool,
    /// The local text a clean merge matched.
    pub merge_source: Option<&'a B>,
    pub local_path: Option<&'a str>,
}

struct Target<'a, H: FileIo + JournalIo<H::Error, H::Bytes>> {
    host: &'a H,
    files: Files<'a, H>,
    path: &'a str,
    bytes: &'a H::Bytes,
    journal: &'a str,
    entry_id: &'a str,
}

impl<H: FileIo + JournalIo<H::Error, H::Bytes>> Destination for Target<'_, H> {
    type Error = H::Error;
    type Bytes = H::Bytes;
    async fn replace(&self, expected: &H::Bytes) -> Result<bool, H::Error> {
        replace(self.host, self.path, expected, self.bytes).await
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

/// Journals a pulled file, then writes it. A crash at any point leaves a
/// journal that recovery can finish or undo.
pub(crate) async fn install_download<H: FileIo + JournalIo<H::Error, H::Bytes> + BlobIo>(
    host: &H,
    write: Download<'_, H::Bytes, H::Transfer>,
    plan: InstallPlan<'_, H::Bytes>,
    reservation: &H::Reservation,
) -> Result<bool, H::Error> {
    let files = Files {
        host,
        reservation: reservation.clone(),
    };
    let path = write.path;
    let revision = write.revision;
    let (source, source_ciphertext, text) = match plan.expected {
        Some(hash) => {
            let Some(source) =
                capture_source(&files, write.previous, path, hash, plan.text).await?
            else {
                return Ok(false);
            };
            (Some(source.blob), source.ciphertext, source.text)
        }
        None => (None, None, None),
    };
    if let Some(ciphertext) = write.ciphertext {
        host.retain(reservation, ciphertext.len() as f64 * 2.0)?;
    }
    let journal_id = host.uuid()?;
    let intent = DownloadIntent {
        kind: DownloadKind::Download,
        entry_id: revision.entry_id.clone(),
        path: path.into(),
        local_path: plan
            .local_path
            .filter(|local| *local != path)
            .map(Into::into),
        revision: revision.revision,
        remote_updated_at: revision.updated_at,
        journal_id: journal_id.clone(),
        created_at: host.now(),
        source,
        target: revision.blob.clone(),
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
    let compare = match (plan.merge_source, text.as_ref()) {
        (Some(source), _) => Some(source),
        (None, Some(text)) if crate::vault::can_replace_text(host, path, text, write.bytes)? => {
            Some(text)
        }
        _ => None,
    };
    let target = Target {
        host,
        files,
        path,
        bytes: write.bytes,
        journal: &journal_id,
        entry_id: &revision.entry_id,
    };
    host.begin(write.transfer, "write").await?;
    let precondition = match (compare, plan.expected, host.creates_atomically()) {
        (Some(bytes), _, _) => Install::Replace(bytes),
        (None, None, true) => Install::Create,
        (None, expected, _) => Install::Verify(expected),
    };
    let installed = install(&target, precondition).await;
    host.finish_stage(write.transfer, "write", installed, |written| *written)
}

struct CapturedSource<B> {
    blob: Blob,
    ciphertext: Option<B>,
    text: Option<B>,
}

/// Only a conditional text replacement keeps the original plaintext alive.
async fn capture_source<H: FileIo + BlobIo>(
    files: &Files<'_, H>,
    previous: Option<&Blob>,
    path: &str,
    expected: &str,
    text: bool,
) -> Result<Option<CapturedSource<H::Bytes>>, H::Error> {
    let host = files.host;
    let Some((hash, bytes)) = files.read_file(path).await? else {
        return Ok(None);
    };
    if hash != expected {
        return Ok(None);
    }
    if let Some(previous) = previous
        && previous.hash == hash
        && let Some((Some(cached), _)) = host.cached(&previous.blob_id).await?
        && cached == hash
    {
        return Ok(Some(CapturedSource {
            blob: previous.clone(),
            ciphertext: None,
            text: text.then_some(bytes),
        }));
    }
    let blob_id = host.uuid()?;
    host.retain(&files.reservation, bytes.len() as f64 * 4.0)?;
    let sealed = host
        .cipher()
        .encrypt_blob(&bytes, &blob_id)
        .await
        .map_err(cipher_error::<H>)?;
    Ok(Some(CapturedSource {
        blob: Blob { blob_id, hash },
        ciphertext: Some(sealed),
        text: text.then_some(bytes),
    }))
}

struct ReplayFile<'a, H: Host, I> {
    files: Files<'a, H>,
    base: Row,
    disk: RefCell<Option<(String, H::Bytes)>>,
    journal: I,
}

struct DownloadJournal<B> {
    intent: RefCell<DownloadIntent>,
    source: Option<B>,
    target: Option<B>,
    pending: Option<String>,
    replacement: RefCell<Option<B>>,
}

struct MergeJournal<B> {
    intent: MergeIntent,
    merged: RefCell<Option<(String, B)>>,
}

type DownloadReplay<'a, H> =
    ReplayFile<'a, H, DownloadJournal<<H as sync_platform::Content>::Bytes>>;
type MergeReplay<'a, H> = ReplayFile<'a, H, MergeJournal<<H as sync_platform::Content>::Bytes>>;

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
            base,
            disk: RefCell::new(None),
            journal: MergeJournal {
                intent,
                merged: RefCell::new(prepared),
            },
        }
    }

    async fn read_merged(&self) -> Result<(String, H::Bytes), H::Error> {
        if let Some(merged) = self.journal.merged.borrow().clone() {
            return Ok(merged);
        }
        let staged = self
            .journal
            .intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let m = &self.journal.intent.mutation;
        let bytes = self
            .files
            .read_base64(&staged.merged_ciphertext, &m.blob_id, &m.hash)
            .await?;
        let merged = (m.hash.clone(), bytes);
        *self.journal.merged.borrow_mut() = Some(merged.clone());
        Ok(merged)
    }
}

impl<H: Host, I> ReplayFile<'_, H, I> {
    fn disk_bytes(&self) -> Result<(String, H::Bytes), H::Error> {
        self.disk
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing original file during write recovery."))
    }
}

impl<H: Host, I> Writer for ReplayFile<'_, H, I> {
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::invalid(message)
    }
    fn uuid(&self) -> Result<String, H::Error> {
        self.files.host.uuid()
    }
    fn now(&self) -> f64 {
        self.files.host.now()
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
        self.files
            .host
            .cipher()
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(cipher_error::<H>)
    }
}

trait RepairFile<H: Host> {
    fn backup_target(&self, path: &str) -> (String, String, f64);
    async fn replacement(&self) -> Result<H::Bytes, H::Error>;
}

impl<H: Host> RepairFile<H> for DownloadReplay<'_, H> {
    fn backup_target(&self, path: &str) -> (String, String, f64) {
        let intent = self.journal.intent.borrow();
        (intent.entry_id.clone(), path.into(), intent.created_at)
    }
    async fn replacement(&self) -> Result<H::Bytes, H::Error> {
        self.journal
            .replacement
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing recovered content"))
    }
}

impl<H: Host> RepairFile<H> for MergeReplay<'_, H> {
    fn backup_target(&self, _: &str) -> (String, String, f64) {
        let intent = &self.journal.intent;
        (
            intent.entry_id.clone(),
            intent.path.clone(),
            intent.mutation.created_at,
        )
    }
    async fn replacement(&self) -> Result<H::Bytes, H::Error> {
        Ok(self.read_merged().await?.1)
    }
}

impl<H: Host, I> JournalWrite for ReplayFile<'_, H, I>
where
    Self: RepairFile<H>,
{
    async fn journal_excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.files.host.excluded(path).await
    }
    async fn save_remote(&self) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::ApplyRemote(remote(&self.base)))
            .await
    }
    async fn save_update(&self, change: Update) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::Reconcile(vec![update::<H>(change)?]))
            .await
    }
    async fn installed(&self, path: &str) -> Result<(), H::Error> {
        let base = &self.base;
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
        self.files
            .host
            .for_write()?
            .run(Op::Upsert {
                entry,
                local_path: Some(path.into()),
                with_blob: false,
            })
            .await
    }
    async fn notify(&self) -> Result<(), H::Error> {
        self.files.host.queued()
    }
    async fn backup(&self, path: &str) -> Result<(), H::Error> {
        let (hash, bytes) = self.disk_bytes()?;
        let (entry_id, path, timestamp) = self.backup_target(path);
        let copy = self
            .files
            .copy(&entry_id, &path, timestamp, (&hash, &bytes))
            .await?;
        copy.save().await.map(drop)
    }
    async fn replace_disk(&self, path: &str) -> Result<(), H::Error> {
        let (_, disk) = self.disk_bytes()?;
        let replacement = self.replacement().await?;
        if !replace(self.files.host, path, &disk, &replacement).await? {
            return Err(self.files.host.changed(vec![path.into()]));
        }
        Ok(())
    }
}

impl<H: Host> DownloadReplay<'_, H> {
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
            crate::memory::blob_working_bytes(cached.len() as f64),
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

impl<H: Host> DownloadIo for DownloadReplay<'_, H> {
    async fn disk(&self, path: &str) -> Result<Option<String>, H::Error> {
        let disk = self.files.read_file(path).await?;
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn moved(&self) -> Result<bool, H::Error> {
        let displaced = self.journal.intent.borrow().displaced.clone();
        match displaced {
            Some(displaced) => self.files.host.exists(&displaced.path).await,
            None => Ok(false),
        }
    }
    async fn other_owner(&self, path: &str) -> Result<bool, H::Error> {
        let owner = self.files.host.local_at(path).await?;
        Ok(owner.is_some_and(|owner| owner.entry_id != self.base.entry_id))
    }
    async fn inspect(&self, path: &str, restore: bool, check: bool) -> Result<Repair, H::Error> {
        let intent = self.journal.intent.borrow().clone();

        let desired = if restore {
            intent.source.is_some()
        } else {
            true
        };
        let received = self
            .read_blob(&intent.target, self.journal.target.clone())
            .await?;
        let previous = match &intent.source {
            Some(source) => self.read_blob(source, self.journal.source.clone()).await?,
            None => H::Bytes::from_vec(Vec::new()),
        };
        let replacement = if restore {
            previous.clone()
        } else {
            received.clone()
        };
        *self.journal.replacement.borrow_mut() = Some(replacement.clone());
        let disk = self.disk.borrow().clone();
        if check {
            let partial = disk
                .as_ref()
                .is_some_and(|(_, disk)| interrupted(disk, &previous, &received));
            if !partial {
                return Ok(Repair::IndependentEdit);
            }
        }
        // Decode text only after the partial-write check has ruled out an independent edit.
        let compare = match &disk {
            Some((_, disk)) if desired => {
                crate::vault::can_replace_text(self.files.host, path, disk, &replacement)?
            }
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
        let host = self.files.host;
        let mut intent = self.journal.intent.borrow().clone();
        let at = host.local_time(intent.created_at)?;
        let backup = rules::available_conflict_copy(path, at, &(), async |candidate: &str| {
            host.exists(candidate).await
        })
        .await?;
        intent.displaced = Some(Displaced {
            path: backup.clone(),
            restore_previous: restore,
        });
        host.for_write()?
            .put_journal(&Stored {
                intent: Intent::Download(intent.clone()),
                source: self.journal.source.clone(),
                target: self.journal.target.clone(),
            })
            .await?;
        *self.journal.intent.borrow_mut() = intent.clone();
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
        let replacement = self.replacement().await?;
        let journal = self.journal.intent.borrow().journal_id.clone();
        if !self
            .files
            .host
            .for_write()?
            .write_if_absent(path, &replacement, &journal)
            .await?
        {
            return Err(self.files.host.changed(vec![path.into()]));
        }
        Ok(())
    }
    async fn discard_stage(&self) -> Result<(), H::Error> {
        let journal = self.journal.intent.borrow().journal_id.clone();
        self.files.host.for_write()?.discard_staged(&journal).await
    }
    async fn cache(&self) -> Result<(), H::Error> {
        let intent = self.journal.intent.borrow().clone();
        let Some(target) = self.journal.target.clone() else {
            return Ok(());
        };
        self.files
            .host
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
        match &self.journal.pending {
            Some(mutation) => {
                self.files
                    .host
                    .for_write()?
                    .run(Op::ClearMutation(mutation.clone()))
                    .await
            }
            None => Ok(()),
        }
    }
}

impl<H: Host> MergeIo for MergeReplay<'_, H> {
    async fn source(&self, path: &str) -> Result<Option<String>, H::Error> {
        let owner = self.files.host.local_at(path).await?;
        let disk = match owner {
            Some(owner) if owner.entry_id != self.journal.intent.entry_id => None,
            _ => self.files.read_file(path).await?,
        };
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn copy(&self) -> Result<bool, H::Error> {
        let (hash, bytes) = self.read_merged().await?;
        let intent = &self.journal.intent;
        let copy = self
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
        let intent = &self.journal.intent;
        let staged = intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let files = &self.files;
        files.host.retain(
            &files.reservation,
            (staged.source_ciphertext.len() + staged.merged_ciphertext.len()) as f64 * 4.0,
        )?;
        let (_, received) = self.read_merged().await?;
        let disk = self.disk.borrow().clone();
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
        Ok(interrupted(&disk, &previous, &received))
    }
    async fn mark_installed(&self) -> Result<(), H::Error> {
        save_merge(self.files.host, &self.journal.intent, true).await
    }
    async fn commit_merge(&self) -> Result<(), H::Error> {
        commit_merge(self.files.host, &self.journal.intent).await
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StateView {
    remote: Option<RemoteView>,
    local: Option<super::Local>,
    dirty: Option<super::Pending>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteView {
    revision: u64,
    blob_id: Option<String>,
}

impl From<StateView> for super::EntryState {
    fn from(state: StateView) -> Self {
        Self {
            remote_revision: state.remote.as_ref().map(|r| r.revision),
            remote_blob_id: state.remote.and_then(|r| r.blob_id),
            local: state.local,
            pending: state.dirty,
        }
    }
}

impl<H: Host> Files<'_, H> {
    pub(super) async fn replay(&self, stored: Stored<H::Bytes>) -> Result<bool, H::Error> {
        let state: Option<StateView> = self
            .host
            .query(Query::State(stored.intent.entry_id().into()))
            .await?;
        let entries: super::EntryState = state.map(Into::into).unwrap_or_default();
        let host = self.host;
        let reservation = self.reservation.clone();
        match stored.intent {
            Intent::Download(intent) => {
                let pending = entries.pending.as_ref().map(|p| p.mutation_id.clone());
                let Some(run) = entries.download(super::DownloadMetadata {
                    installed_path: intent.local_path.as_ref().unwrap_or(&intent.path).clone(),
                    revision: intent.revision,
                    pending_mutation_id: intent.pending_mutation_id.clone(),
                    source_hash: intent.source.as_ref().map(|blob| blob.hash.clone()),
                    target_hash: intent.target.hash.clone(),
                    restore_previous: intent.displaced.as_ref().map(|d| d.restore_previous),
                }) else {
                    return Ok(true);
                };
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
                let io = DownloadReplay {
                    files: Files { host, reservation },
                    base,
                    disk: RefCell::new(None),
                    journal: DownloadJournal {
                        intent: RefCell::new(intent),
                        source: stored.source,
                        target: stored.target,
                        pending,
                        replacement: RefCell::new(None),
                    },
                };
                replay_download(&io, &io.base, run).await
            }
            Intent::Merge(intent) => {
                let Some(run) = entries.merge(super::MergeMetadata {
                    path: intent.path.clone(),
                    revision: intent.mutation.base_revision,
                    base_blob_id: intent.mutation.base_blob_id.clone(),
                    source_mutation_id: intent.source_mutation_id.clone(),
                    source_hash: intent.source_hash.clone(),
                    merged_hash: intent.mutation.hash.clone(),
                    installed: intent.installed.unwrap_or(false),
                    keep_source: intent.keep_source.unwrap_or(false),
                    staged: intent.staged.is_some(),
                }) else {
                    return Ok(true);
                };
                let io = MergeReplay::new(host, reservation, intent, None);
                replay_merge(&io, &io.base, run).await
            }
        }
    }
}

#[cfg(test)]
mod tests;
