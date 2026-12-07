//! File content held by one pull window slot: authenticated remote bytes,
//! prepared merges and conflict copy sources. Bytes stay in host buffers. The
//! host supplies memory admission, hashing, vault reads, blob transfer and
//! the blob cache.

use std::{cell::RefCell, collections::HashMap, rc::Rc};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::Serialize;
use serde_json::Value;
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
pub trait Host {
    type Error;
    type Bytes: Bytes + Clone;
    type Reservation;
    type Transfer: Clone;
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    /// The local file no longer matches the snapshot pull planned from.
    fn snapshot_changed(&self, path: &str) -> Self::Error;
    fn cipher(&self) -> &crypto::Cipher<Self::Crypto>;

    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, Self::Error>;
    /// Charges more bytes to a reservation without waiting.
    fn retain(&self, reservation: &Self::Reservation, bytes: f64) -> Result<(), Self::Error>;
    fn release(&self, reservation: &Self::Reservation);

    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn size(&self, path: &str) -> Result<f64, Self::Error>;
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// Hashes a vault file, streaming large files where the host can.
    async fn hash_file(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<String, Self::Error>;
    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;

    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Self::Transfer, Self::Error>;
    async fn begin(&self, transfer: &Self::Transfer, stage: &str) -> Result<(), Self::Error>;
    fn end(&self, transfer: &Self::Transfer, stage: &str, ok: bool);
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
    /// Downloads a blob. Selection changes may cancel the transfer.
    async fn download(
        &self,
        blob_id: &str,
        transfer: &Self::Transfer,
    ) -> Result<Self::Bytes, Self::Error>;
    /// Fails when the device file selection changed.
    fn check(&self) -> Result<(), Self::Error>;

    async fn cached(
        &self,
        blob_id: &str,
    ) -> Result<Option<(Option<String>, Self::Bytes)>, Self::Error>;
    async fn cache(&self, blob: Cached<'_, Self::Bytes>) -> Result<(), Self::Error>;

    /// Whether the host can compare `text` before replacing the file.
    fn comparable(&self, text: &Self::Bytes, path: &str) -> Result<bool, Self::Error>;
    /// Atomic vault writes need no journal ciphertext.
    fn atomic_writes(&self) -> bool;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
}

/// Working memory for a download: the envelope, plaintext and a copy.
pub fn working_bytes(stored: f64) -> f64 {
    3.0 * stored
}

fn plaintext_hint(stored: f64) -> f64 {
    (stored - crypto::encrypted_blob_size(0) as f64).max(0.0)
}

/// A merge ready to install.
pub enum Prepared<B> {
    /// Replace the unchanged local text with the merge and upload it.
    Local { source: B, bytes: B, intent: Value },
    /// The merge equals the remote file. Install it if the local text is unchanged.
    RemoteText { source: B },
    /// Keep the local file and install the merge beside it.
    KeepSource {
        hash: String,
        bytes: B,
        intent: Value,
    },
}

pub struct Loaded<H: Host> {
    /// The download plan, as journals record it.
    pub plan: Value,
    pub path: String,
    pub hash: String,
    pub transfer: Option<H::Transfer>,
    pub bytes: H::Bytes,
    pub journal: Option<H::Bytes>,
    pub merge: Option<Prepared<H::Bytes>>,
}

pub struct Payload<H: Host> {
    pub reservation: H::Reservation,
    pub blobs: RefCell<HashMap<String, Loaded<H>>>,
    pub copies: RefCell<HashMap<String, H::Bytes>>,
}

/// The slots of one pull. Each slot owns its reservation and content.
pub struct Payloads<H: Host> {
    pub host: H,
    slots: RefCell<HashMap<usize, Rc<Payload<H>>>>,
}

fn cipher_error<H: Host>(error: crypto::Error<H::Error>) -> H::Error {
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => H::invalid(&message),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Staged {
    source_blob_id: String,
    source_ciphertext: String,
    merged_ciphertext: String,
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
            self.host.release(&payload.reservation);
        }
    }

    /// Downloads and the local files that conflict copies or merges may read.
    pub async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64, H::Error> {
        let mut bytes: f64 = sizes.iter().map(|size| working_bytes(*size as f64)).sum();
        for path in paths {
            if self.host.exists(path).await? {
                bytes += self.host.size(path).await? * 8.0;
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
        self.host
            .hash_file(path, size, &payload.reservation)
            .await
            .map(Some)
    }

    /// Reads a local file, charging its size and the merge working space.
    async fn read(&self, payload: &Payload<H>, path: &str) -> Result<H::Bytes, H::Error> {
        let size = self.host.size(path).await?;
        self.host.retain(&payload.reservation, size * 8.0)?;
        let bytes = self.host.read(path).await?;
        let extra = bytes.len() as f64 - size;
        if extra > 0.0 {
            self.host.retain(&payload.reservation, extra * 8.0)?;
        }
        Ok(bytes)
    }

    /// Keeps the current bytes at `path` for a conflict copy at `destination`.
    pub async fn copy(&self, slot: usize, path: &str, destination: &str) -> Result<(), H::Error> {
        let payload = self.slot(slot)?;
        let bytes = self.read(&payload, path).await?;
        payload
            .copies
            .borrow_mut()
            .insert(destination.into(), bytes);
        Ok(())
    }

    pub async fn content(&self, slot: usize, plan: &Download<'_>) -> Result<(), H::Error> {
        let payload = self.slot(slot)?;
        if plan.content == super::Content::Adopt {
            return self.adopt(&payload, plan).await;
        }
        let state = plan.state;
        let blob_id = state
            .blob_id
            .as_deref()
            .ok_or_else(|| H::invalid("Missing pull blob"))?;
        let host = &self.host;
        let transfer = host.transfer(plan.final_path, state.blob_size.map(plaintext_hint))?;
        let encrypted = host.download(blob_id, &transfer).await?;
        host.check()?;
        let stored = encrypted.len() as f64;
        if state.blob_size.is_some_and(|size| size != stored) {
            return Err(H::invalid(&format!(
                "Entry state {} blob size does not match metadata.",
                state.entry_id
            )));
        }
        host.observe(&transfer, plaintext_hint(stored));
        host.retain(&payload.reservation, working_bytes(stored))?;
        let plaintext = self
            .stage(&transfer, stage::DECRYPT, async || {
                host.cipher()
                    .decrypt_blob(&encrypted, blob_id)
                    .await
                    .map_err(cipher_error::<H>)
            })
            .await?;
        let mismatch = || {
            H::invalid(&format!(
                "Entry state {}@{} hash does not match metadata.",
                state.entry_id, state.revision
            ))
        };
        let (hash, bytes) = self
            .stage(&transfer, stage::VERIFY, async || {
                let (hash, bytes) = host.hash(plaintext).await?;
                if hash != plan.hash {
                    return Err(mismatch());
                }
                Ok((hash, bytes))
            })
            .await?;
        if plan.cache_base {
            host.cache(Cached {
                blob_id,
                hash: &hash,
                bytes: &encrypted,
                entry_id: &state.entry_id,
            })
            .await?;
        }
        let journal = (!plan.cache_base && !host.atomic_writes()).then_some(encrypted);
        let loaded = Loaded {
            plan: serde_json::to_value(plan).map_err(|_| H::invalid("Invalid pull plan"))?,
            path: plan.final_path.into(),
            hash: plan.hash.into(),
            transfer: Some(transfer),
            bytes,
            journal,
            merge: None,
        };
        payload
            .blobs
            .borrow_mut()
            .insert(state.entry_id.clone(), loaded);
        Ok(())
    }

    async fn stage<T>(
        &self,
        transfer: &H::Transfer,
        stage: &str,
        work: impl AsyncFnOnce() -> Result<T, H::Error>,
    ) -> Result<T, H::Error> {
        self.host.begin(transfer, stage).await?;
        let result = work().await;
        self.host.end(transfer, stage, result.is_ok());
        result
    }

    /// The local file already holds the remote content. Verify it and cache
    /// it as the merge base when needed.
    async fn adopt(&self, payload: &Payload<H>, plan: &Download<'_>) -> Result<(), H::Error> {
        let path = plan.final_path;
        let host = &self.host;
        if !host.exists(path).await? {
            return Err(host.snapshot_changed(path));
        }
        if !plan.cache_base {
            let size = host.size(path).await?;
            if host.hash_file(path, size, &payload.reservation).await? != plan.hash {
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
            .map_err(cipher_error::<H>)?;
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
        let (path, remote_hash, remote, state) = {
            let blobs = payload.blobs.borrow();
            let blob = blobs
                .get(id)
                .ok_or_else(|| H::invalid("Missing prepared pull content"))?;
            (
                blob.path.clone(),
                blob.hash.clone(),
                blob.bytes.clone(),
                blob.plan["state"].clone(),
            )
        };
        let (Some(base_blob), Some(base_hash)) = (&base.blob_id, &base.hash) else {
            return Err(H::invalid("Incomplete pull merge plan"));
        };
        let host = &self.host;
        let Some((Some(cached_hash), cached)) = host.cached(base_blob).await? else {
            return Ok(None);
        };
        if &cached_hash != base_hash || !host.exists(&path).await? {
            return Ok(None);
        }
        host.retain(&payload.reservation, cached.len() as f64 * 8.0)?;
        let base_bytes = host
            .cipher()
            .decrypt_blob(&cached, base_blob)
            .await
            .map_err(cipher_error::<H>)?;
        let local = self.read(&payload, &path).await?;
        let local_text = local.to_vec();
        let Some(merged) = merge_bytes(&base_bytes.to_vec(), &local_text, &remote.to_vec()) else {
            return Ok(None);
        };
        if std::str::from_utf8(&local_text).is_err() {
            return Err(H::invalid("Invalid UTF-8 in clean merge source"));
        }
        let (merged_hash, merged) = host.hash(H::Bytes::from_vec(merged)).await?;
        let keep_source = !host.comparable(&local, &path)?;
        let prepared = if merged_hash == remote_hash && !keep_source {
            Prepared::RemoteText { source: local }
        } else {
            let (source_hash, local) = host.hash(local).await?;
            let intent = self
                .intent(
                    &payload,
                    Intent {
                        dirty,
                        path: &path,
                        remote_hash: &remote_hash,
                        state: &state,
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
                    hash: merged_hash,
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
        if let Some(blob) = payload.blobs.borrow_mut().get_mut(id) {
            blob.merge = Some(prepared);
        }
        Ok(Some(kind))
    }

    /// The durable record that lets recovery finish a merge after a crash.
    async fn intent(
        &self,
        payload: &Payload<H>,
        input: Intent<'_, H::Bytes>,
    ) -> Result<Value, H::Error> {
        let host = &self.host;
        let cipher = host.cipher();
        let invalid = || H::invalid("Invalid pull merge plan");
        let revision = input.state["revision"].as_u64().ok_or_else(invalid)?;
        let blob_id = host.uuid()?;
        let source_blob_id = host.uuid()?;
        let (local, merged) = (input.local, input.merged);
        host.retain(
            &payload.reservation,
            (local.len() + merged.len()) as f64 * 4.0,
        )?;
        let seal = async |bytes: &H::Bytes, id: &str| {
            cipher
                .encrypt_blob(bytes, id)
                .await
                .map(|sealed| STANDARD.encode(sealed.to_vec()))
                .map_err(cipher_error::<H>)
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
        let context = Context {
            entry_id: &input.dirty.entry_id,
            revision: revision + 1,
            op: Operation::Upsert,
            blob_id: Some(&blob_id),
        };
        let encrypted_metadata = cipher
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(cipher_error::<H>)?;
        Ok(serde_json::json!({
            "entryId": input.dirty.entry_id,
            "path": input.path,
            "keepSource": input.keep_source,
            "sourceMutationId": input.dirty.mutation_id,
            "staged": staged,
            "sourceHash": input.source_hash,
            "remoteUpdatedAt": input.state["updatedAt"],
            "mutation": {
                "entryId": input.dirty.entry_id,
                "mutationId": host.uuid()?,
                "op": "upsert",
                "baseRevision": revision,
                "baseBlobId": input.state["blobId"],
                "baseHash": input.remote_hash,
                "blobId": blob_id,
                "hash": input.merged_hash,
                "createdAt": host.now(),
                "encryptedMetadata": encrypted_metadata,
            },
        }))
    }
}

struct Intent<'a, B> {
    dirty: &'a Pending,
    path: &'a str,
    remote_hash: &'a str,
    state: &'a Value,
    keep_source: bool,
    local: &'a B,
    merged: &'a B,
    merged_hash: &'a str,
    source_hash: &'a str,
}
