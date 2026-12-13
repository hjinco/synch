//! File content held by one pull window slot: authenticated remote bytes,
//! prepared merges and conflict copy sources. Bytes stay in host buffers. The
//! host supplies memory admission, hashing, vault reads, blob transfer and
//! the blob cache.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use crate::blob::{self, Verified, plaintext_hint};
use crate::recovery::host::{self as recovery, MergeIntent, MergeMutation, Staged};
use crate::vault::merge_working_bytes;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use sync_content::memory::Reservation;
use sync_platform::{Bytes, Crypto};

use super::{Base, Download, Merge, Metadata, Pending};
use crate::{Operation, conflict::merge_bytes, crypto, mutation::Context};

/// Diagnostics stages, matching the host's transfer log.
pub mod stage {
    pub const DECRYPT: &str = "decrypt";
    pub const VERIFY: &str = "verify";
}

/// A cached encrypted blob.
pub struct Cached<'a, B> {
    pub blob_id: &'a str,
    pub hash: &'a str,
    pub bytes: &'a B,
    pub entry_id: &'a str,
}

#[allow(async_fn_in_trait)]
pub trait Host: crate::vault::VaultContent + sync_content::ports::Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    /// The local file no longer matches the snapshot pull planned from.
    fn snapshot_changed(&self, path: &str) -> Self::Error;
    fn cipher(&self) -> &crypto::Cipher<Self::Crypto>;

    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, Self::Error>;

    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Self::Transfer, Self::Error>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
    /// Downloads a blob. Selection changes may cancel the transfer.
    async fn download(
        &self,
        blob_id: &str,
        transfer: &Self::Transfer,
    ) -> Result<Self::Bytes, Self::Error>;

    async fn cached(
        &self,
        blob_id: &str,
    ) -> Result<Option<(Option<String>, Self::Bytes)>, Self::Error>;
    async fn cache(&self, blob: Cached<'_, Self::Bytes>) -> Result<(), Self::Error>;

    /// Atomic vault writes need no journal ciphertext.
    fn atomic_writes(&self) -> bool;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
}

pub use crate::blob::download_working_bytes as working_bytes;

/// A merge ready to install.
enum Prepared<B> {
    /// Replace the unchanged local text with the merge and upload it.
    Local {
        source: B,
        bytes: B,
        intent: Box<MergeIntent>,
    },
    /// The merge equals the remote file. Install it if the local text is unchanged.
    RemoteText { source: B },
    /// Keep the local file and install the merge beside it.
    KeepSource { bytes: B, intent: Box<MergeIntent> },
}

pub struct Loaded<H: Host> {
    revision: recovery::DownloadRevision,
    previous: Option<recovery::Blob>,
    pub path: String,
    pub transfer: H::Transfer,
    pub bytes: H::Bytes,
    ciphertext: Option<H::Bytes>,
    // Snapshot the prepared merge before awaiting host I/O without copying file buffers.
    merge: RefCell<Option<Rc<Prepared<H::Bytes>>>>,
}

pub struct Payload<H: Host> {
    pub reservation: H::Reservation,
    blobs: RefCell<HashMap<String, Rc<Loaded<H>>>>,
    pub copies: RefCell<HashMap<String, H::Bytes>>,
}

impl<H: Host> Payload<H> {
    pub fn blob(&self, id: &str) -> Result<Rc<Loaded<H>>, H::Error> {
        self.blobs
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| H::invalid("Missing prepared pull content"))
    }

    pub(crate) async fn journal<R>(
        &self,
        host: &R,
        id: &str,
        expected: Option<&str>,
        pending: Option<&str>,
        local_path: Option<&str>,
        text: bool,
    ) -> Result<bool, H::Error>
    where
        R: recovery::BlobIo
            + recovery::JournalIo<H::Error, H::Bytes>
            + recovery::FileIo<
                Error = H::Error,
                Bytes = H::Bytes,
                Transfer = H::Transfer,
                Reservation = H::Reservation,
            >,
    {
        let blob = self.blob(id)?;
        let merge = blob.merge.borrow().clone();
        let merge_source = match merge.as_deref() {
            Some(Prepared::RemoteText { source }) => Some(source),
            _ => None,
        };
        recovery::install_download(
            host,
            recovery::Download {
                revision: &blob.revision,
                path: &blob.path,
                previous: blob.previous.as_ref(),
                bytes: &blob.bytes,
                transfer: &blob.transfer,
                ciphertext: blob.ciphertext.as_ref(),
            },
            recovery::InstallPlan {
                expected,
                pending,
                local_path,
                text,
                merge_source,
            },
            &self.reservation,
        )
        .await
    }
}

impl<H: Host> Loaded<H> {
    pub async fn replace<R>(&self, host: &R, local: bool) -> Result<bool, H::Error>
    where
        R: recovery::JournalIo<H::Error, H::Bytes>
            + recovery::FileIo<Error = H::Error, Bytes = H::Bytes, Transfer = H::Transfer>,
    {
        let merge = self.merge.borrow().clone();
        let (source, bytes, intent) = match (merge.as_deref(), local) {
            (
                Some(Prepared::Local {
                    source,
                    bytes,
                    intent,
                }),
                true,
            ) => (source, bytes, Some(intent.as_ref())),
            (Some(Prepared::RemoteText { source }), false) => (source, &self.bytes, None),
            _ => return Err(H::invalid("Missing conditional pull write")),
        };
        recovery::replace_text(host, &self.path, source, bytes, &self.transfer, intent).await
    }

    pub async fn preserve<R>(&self, host: &R, reservation: H::Reservation) -> Result<bool, H::Error>
    where
        R: recovery::Host<Error = H::Error, Bytes = H::Bytes, Reservation = H::Reservation>,
    {
        let merge = self.merge.borrow().clone();
        let Some(Prepared::KeepSource { bytes, intent }) = merge.as_deref() else {
            return Err(H::invalid("Missing preserved merge"));
        };
        recovery::preserve_merge(host, reservation, intent, bytes.clone()).await
    }

    pub async fn commit_merge<R: recovery::EntryWrites<H::Error>>(
        &self,
        host: &R,
    ) -> Result<(), H::Error> {
        let merge = self.merge.borrow().clone();
        let Some(Prepared::Local { intent, .. }) = merge.as_deref() else {
            return Err(H::invalid("Missing local merge"));
        };
        recovery::commit_merge(host, intent).await
    }
}

/// The slots of one pull. Each slot owns its reservation and content.
pub struct Payloads<H: Host> {
    pub host: H,
    slots: RefCell<HashMap<usize, Rc<Payload<H>>>>,
}

impl<H: Host> Payloads<H> {
    pub fn new(host: H) -> Self {
        Self {
            host,
            slots: RefCell::new(HashMap::new()),
        }
    }

    pub fn slot(&self, slot: usize) -> Result<Rc<Payload<H>>, H::Error> {
        self.slots
            .borrow()
            .get(&slot)
            .cloned()
            .ok_or_else(|| H::invalid("Missing pull reservation"))
    }

    pub async fn reserve(&self, slot: usize, bytes: f64) -> Result<(), H::Error> {
        let reservation = self.host.reserve(bytes).await?;
        let payload = Payload {
            reservation,
            blobs: RefCell::default(),
            copies: RefCell::default(),
        };
        self.slots.borrow_mut().insert(slot, Rc::new(payload));
        Ok(())
    }

    pub fn release(&self, slot: usize) {
        if let Some(payload) = self.slots.borrow_mut().remove(&slot) {
            payload.reservation.release();
        }
    }

    /// Downloads and the local files that conflict copies or merges may read.
    pub async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64, H::Error> {
        let mut bytes: f64 = sizes.iter().map(|size| working_bytes(*size as f64)).sum();
        for path in paths {
            if self.host.exists(path).await? {
                bytes += merge_working_bytes(self.host.size(path).await?);
            }
        }
        Ok(bytes)
    }

    /// The disk hash of `path`, or `None` when it is absent.
    pub async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, H::Error> {
        let payload = self.slot(slot)?;
        self.disk_hash(&payload, path).await
    }

    async fn disk_hash(
        &self,
        payload: &Payload<H>,
        path: &str,
    ) -> Result<Option<String>, H::Error> {
        if !self.host.exists(path).await? {
            return Ok(None);
        }
        let size = self.host.size(path).await?;
        crate::local::read::hash_file(&self.host, path, size, &payload.reservation)
            .await
            .map(Some)
    }

    /// Reads a local file, charging its size and the merge working space.
    async fn read(&self, payload: &Payload<H>, path: &str) -> Result<H::Bytes, H::Error> {
        let size = self.host.size(path).await?;
        self.host
            .read_for_merge(path, size, &payload.reservation)
            .await
    }

    /// Keeps the current bytes at `path` for a conflict copy at `destination`.
    pub async fn copy(
        &self,
        slot: usize,
        path: &str,
        destination: &str,
    ) -> Result<String, H::Error> {
        let payload = self.slot(slot)?;
        let size = self.host.size(path).await?;
        let (hash, bytes) = self
            .host
            .verified_read(path, size, &payload.reservation)
            .await?;
        payload
            .copies
            .borrow_mut()
            .insert(destination.into(), bytes);
        Ok(hash)
    }

    pub async fn content(
        &self,
        slot: usize,
        plan: &Download<'_>,
        check: super::Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let payload = self.slot(slot)?;
        if plan.content == super::Content::Adopt {
            return self.adopt(&payload, plan, check).await;
        }
        let state = plan.state;
        let blob_id = state
            .blob_id
            .as_deref()
            .ok_or_else(|| H::invalid("Missing pull blob"))?;
        let (transfer, verified) = self
            .download(&payload.reservation, plan, blob_id, check)
            .await?;
        let Verified {
            hash,
            bytes,
            ciphertext,
        } = verified;
        let loaded = Loaded {
            revision: recovery::DownloadRevision {
                entry_id: state.entry_id.clone(),
                revision: state.revision,
                updated_at: state.updated_at,
                blob: recovery::Blob {
                    blob_id: blob_id.into(),
                    hash,
                },
            },
            previous: plan.existing.and_then(|row| {
                Some(recovery::Blob {
                    blob_id: row.blob_id.clone()?,
                    hash: row.hash.clone()?,
                })
            }),
            path: plan.final_path.into(),
            transfer,
            bytes,
            ciphertext,
            merge: RefCell::default(),
        };
        payload
            .blobs
            .borrow_mut()
            .insert(state.entry_id.clone(), Rc::new(loaded));
        Ok(())
    }

    /// Only verified files can populate the merge cache or enter an install slot.
    async fn download(
        &self,
        reservation: &H::Reservation,
        plan: &Download<'_>,
        blob_id: &str,
        check: super::Check<'_, H::Error>,
    ) -> Result<(H::Transfer, Verified<H::Bytes>), H::Error> {
        let state = plan.state;
        let host = &self.host;
        let transfer = host.transfer(plan.final_path, state.blob_size.map(plaintext_hint))?;
        check("pull")?;
        let encrypted = host.download(blob_id, &transfer).await?;
        check("pull")?;
        let stored = encrypted.len() as f64;
        if state.blob_size.is_some_and(|size| size != stored) {
            return Err(H::invalid(&format!(
                "Entry state {} blob size does not match metadata.",
                state.entry_id
            )));
        }
        host.observe(&transfer, plaintext_hint(stored));
        reservation.retain(working_bytes(stored))?;
        let decrypt = async {
            blob::decrypt(
                host.cipher(),
                &encrypted,
                blob_id,
                Some(plan.hash),
                H::invalid,
            )
            .await
        };
        let content = host
            .run_stage(&transfer, stage::DECRYPT, decrypt, |_| true)
            .await?;
        let mismatch = || {
            H::invalid(&format!(
                "Entry state {}@{} hash does not match metadata.",
                state.entry_id, state.revision
            ))
        };
        let (hash, bytes) = host
            .run_stage(
                &transfer,
                stage::VERIFY,
                content.verify(|bytes| host.hash(bytes), mismatch),
                |_| true,
            )
            .await?;
        if plan.cache_base {
            check("pull")?;
            host.cache(Cached {
                blob_id,
                hash: &hash,
                bytes: &encrypted,
                entry_id: &state.entry_id,
            })
            .await?;
        }
        let ciphertext = (!plan.cache_base && !host.atomic_writes()).then_some(encrypted);
        Ok((
            transfer,
            Verified {
                bytes,
                hash,
                ciphertext,
            },
        ))
    }

    /// The local file already holds the remote content. Verify it and cache
    /// it as the merge base when needed.
    async fn adopt(
        &self,
        payload: &Payload<H>,
        plan: &Download<'_>,
        check: super::Check<'_, H::Error>,
    ) -> Result<(), H::Error> {
        let path = plan.final_path;
        let host = &self.host;
        if !host.exists(path).await? {
            return Err(host.snapshot_changed(path));
        }
        if !plan.cache_base {
            let size = host.size(path).await?;
            if crate::local::read::hash_file(host, path, size, &payload.reservation).await?
                != plan.hash
            {
                return Err(host.snapshot_changed(path));
            }
            return Ok(());
        }
        let bytes = self.read(payload, path).await?;
        let (hash, bytes) = host.hash(bytes).await?;
        if hash != plan.hash {
            return Err(host.snapshot_changed(path));
        }
        let blob_id = plan
            .state
            .blob_id
            .as_deref()
            .ok_or_else(|| H::invalid("Missing pull blob"))?;
        let encrypted = host
            .cipher()
            .encrypt_blob(&bytes, blob_id)
            .await
            .map_err(|error| error.into_host(H::invalid))?;
        check("pull")?;
        host.cache(Cached {
            blob_id,
            hash: &hash,
            bytes: &encrypted,
            entry_id: &plan.state.entry_id,
        })
        .await
    }

    /// Three-way merges a pending text edit with the downloaded remote text.
    /// `None` leaves the conflict to the configured policy.
    pub async fn merge(
        &self,
        slot: usize,
        id: &str,
        dirty: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, H::Error> {
        let payload = self.slot(slot)?;
        let blob = payload.blob(id)?;
        let path = blob.path.as_str();
        let remote_hash = blob.revision.blob.hash.as_str();
        let remote = &blob.bytes;
        let (Some(base_blob), Some(base_hash)) = (&base.blob_id, &base.hash) else {
            return Err(H::invalid("Incomplete pull merge plan"));
        };
        let host = &self.host;
        let Some((Some(cached_hash), cached)) = host.cached(base_blob).await? else {
            return Ok(None);
        };
        if &cached_hash != base_hash || !host.exists(path).await? {
            return Ok(None);
        }
        payload
            .reservation
            .retain(merge_working_bytes(cached.len() as f64))?;
        let base_bytes = host
            .cipher()
            .decrypt_blob(&cached, base_blob)
            .await
            .map_err(|error| error.into_host(H::invalid))?;
        let local = self.read(&payload, path).await?;
        let local_text = local.to_vec();
        let Some(merged) = merge_bytes(&base_bytes.to_vec(), &local_text, &remote.to_vec()) else {
            return Ok(None);
        };
        if std::str::from_utf8(&local_text).is_err() {
            return Err(H::invalid("Invalid UTF-8 in clean merge source"));
        }
        let (merged_hash, merged) = host.hash(H::Bytes::from_vec(merged)).await?;
        let keep_source = !host.comparable(&local, path)?;
        let prepared = if merged_hash == remote_hash && !keep_source {
            Prepared::RemoteText { source: local }
        } else {
            let (source_hash, local) = host.hash(local).await?;
            let intent = self
                .intent(
                    &payload,
                    Intent {
                        dirty,
                        path,
                        revision: &blob.revision,
                        keep_source,
                        local: &local,
                        merged: &merged,
                        merged_hash: &merged_hash,
                        source_hash: &source_hash,
                    },
                )
                .await?;
            if keep_source {
                Prepared::KeepSource {
                    bytes: merged,
                    intent,
                }
            } else {
                Prepared::Local {
                    source: local,
                    bytes: merged,
                    intent,
                }
            }
        };
        let kind = match prepared {
            Prepared::Local { .. } => Merge::Local,
            Prepared::RemoteText { .. } => Merge::RemoteText,
            Prepared::KeepSource { .. } => Merge::KeepSource,
        };
        blob.merge.replace(Some(Rc::new(prepared)));
        Ok(Some(kind))
    }

    /// The durable record that lets recovery finish a merge after a crash.
    async fn intent(
        &self,
        payload: &Payload<H>,
        input: Intent<'_, H::Bytes>,
    ) -> Result<Box<MergeIntent>, H::Error> {
        let host = &self.host;
        let cipher = host.cipher();
        let revision = input.revision.revision;
        let blob_id = host.uuid()?;
        let source_blob_id = host.uuid()?;
        let (local, merged) = (input.local, input.merged);
        payload
            .reservation
            .retain((local.len() + merged.len()) as f64 * 4.0)?;
        let seal = async |bytes: &H::Bytes, id: &str| {
            cipher
                .encrypt_blob(bytes, id)
                .await
                .map(|sealed| STANDARD.encode(sealed.to_vec()))
                .map_err(|error| error.into_host(H::invalid))
        };
        let staged = Staged {
            source_ciphertext: seal(local, &source_blob_id).await?,
            merged_ciphertext: seal(merged, &blob_id).await?,
            source_blob_id,
        };
        let metadata = Metadata {
            path: input.path.into(),
            hash: Some(input.merged_hash.into()),
        };
        let context = Context::pending(
            &input.dirty.entry_id,
            Operation::Upsert,
            Some(&blob_id),
            revision,
        )
        .ok_or_else(|| H::invalid("Invalid pull merge revision"))?;
        let encrypted_metadata = cipher
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(|error| error.into_host(H::invalid))?;
        Ok(Box::new(MergeIntent {
            entry_id: input.dirty.entry_id.clone(),
            path: input.path.into(),
            keep_source: Some(input.keep_source),
            installed: None,
            source_mutation_id: input.dirty.mutation_id.clone(),
            staged: Some(staged),
            source_hash: input.source_hash.into(),
            remote_updated_at: input.revision.updated_at,
            mutation: MergeMutation {
                entry_id: input.dirty.entry_id.clone(),
                mutation_id: host.uuid()?,
                base_revision: revision,
                base_blob_id: input.revision.blob.blob_id.clone(),
                base_hash: input.revision.blob.hash.clone(),
                blob_id,
                hash: input.merged_hash.into(),
                created_at: host.now(),
                encrypted_metadata,
                // Preserve the operation field in the persisted journal.
                extra: [("op".into(), Value::from("upsert"))].into_iter().collect(),
            },
            extra: Default::default(),
        }))
    }
}

struct Intent<'a, B> {
    dirty: &'a Pending,
    path: &'a str,
    revision: &'a recovery::DownloadRevision,
    keep_source: bool,
    local: &'a B,
    merged: &'a B,
    merged_hash: &'a str,
    source_hash: &'a str,
}

/// A write sees only the slot reserved for its application. Keep host buffers
/// in their original representation and release map borrows before file I/O.
pub struct PreparedSlot<H: Host> {
    pub(crate) content: Rc<Payloads<H>>,
    pub(crate) slot: usize,
}

impl<H: Host> PreparedSlot<H> {
    pub fn payload(&self) -> Result<Rc<Payload<H>>, H::Error> {
        self.content.slot(self.slot)
    }
    pub async fn hash(&self, path: &str) -> Result<Option<String>, H::Error> {
        self.content.hash(self.slot, path).await
    }
    pub fn destination(&self, id: &str) -> Result<super::ExpectedFile, H::Error> {
        let blob = self.payload()?.blob(id)?;
        Ok(super::ExpectedFile {
            path: blob.path.clone(),
            hash: Some(blob.revision.blob.hash.clone()),
        })
    }
    pub async fn create_conflict_copy(
        &self,
        path: &str,
        writer: &impl crate::vault::Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        let bytes = self
            .payload()?
            .copies
            .borrow()
            .get(path)
            .cloned()
            .ok_or_else(|| H::invalid("Missing conflict copy"))?;
        crate::vault::create(writer, path, &bytes, &self.content.host.uuid()?).await
    }
    pub async fn install(
        &self,
        id: &str,
        expected: &super::DiskExpectation,
        writer: &impl crate::vault::Writer<Bytes = H::Bytes, Error = H::Error>,
    ) -> Result<bool, H::Error> {
        use super::DiskExpectation::*;
        use crate::vault;
        let payload = self.payload()?;
        let blob = payload.blob(id)?;
        let host = &self.content.host;
        let apply = async {
            let path = &blob.path;
            match expected {
                Absent => {
                    return vault::create_download(writer, path, &blob.bytes, &host.uuid()?).await;
                }
                Present(hash) => {
                    if !host.exists(path).await? {
                        return Ok(false);
                    }
                    let size = host.size(path).await?;
                    let (current, bytes) =
                        host.verified_read(path, size, &payload.reservation).await?;
                    if current != *hash {
                        return Ok(false);
                    }
                    if crate::rules::auto_merge(path)
                        && vault::can_replace_text(host, path, &bytes, &blob.bytes)?
                    {
                        return vault::replace(
                            writer,
                            path,
                            vault::Expected::Bytes(&bytes),
                            &blob.bytes,
                        )
                        .await;
                    }
                }
                Replica => (),
            }
            vault::write(writer, path, &blob.bytes).await?;
            Ok(true)
        };
        host.run_stage(&blob.transfer, "write", apply, |written| *written)
            .await
    }
}
