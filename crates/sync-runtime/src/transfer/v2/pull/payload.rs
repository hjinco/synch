//! Own the reservations and host buffers for one pull window. Download and
//! merge prepare content without writing vault files. Installation consumes
//! that preparation under the application locks.
mod download;
mod install;
mod merge;

use crate::recovery::host::{self as recovery, MergeIntent};
use std::{cell::RefCell, collections::HashMap, rc::Rc};
use sync_content::{blob::WorkingBytes, crypto};
use sync_platform::Crypto;
use sync_vault_io::merge_working_bytes;

/// A cached encrypted blob.
pub struct Cached<'a, B> {
    pub blob_id: &'a str,
    pub hash: &'a str,
    pub bytes: &'a B,
    pub entry_id: &'a str,
}

#[allow(async_fn_in_trait)]
pub trait Host: sync_vault_io::VaultContent + sync_content::ports::Stages<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    /// The local file no longer matches the snapshot pull planned from.
    fn snapshot_changed(&self, path: &str) -> Self::Error;
    fn cipher(&self) -> &crypto::Cipher<Self::Crypto>;

    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, Self::Error>;
    // Merges can also need a cached base with no size catalog.
    fn bulk_window(&self) -> Option<u64> {
        None
    }
    fn uses_snapshot(&self) -> bool {
        false
    }
    async fn reserve_snapshot(&self, bytes: f64) -> Result<Self::Reservation, Self::Error> {
        self.reserve(bytes).await
    }

    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Self::Transfer, Self::Error>;
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
    /// Downloads a blob. Selection changes may cancel the transfer.
    async fn download(
        &self,
        blob_id: &str,
        limit: Option<u64>,
        hold: sync_resources::memory::Hold,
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

/// Pull and recovery must agree on the buffers, reservation and transfer
/// used for the same file. Hosts need no conversion when a journal is required.
pub trait RecoveryFor<H: Host>:
    recovery::Host<
        Error = H::Error,
        Bytes = H::Bytes,
        Reservation = H::Reservation,
        Transfer = H::Transfer,
    >
{
}
impl<H: Host, R> RecoveryFor<H> for R where
    R: recovery::Host<
            Error = H::Error,
            Bytes = H::Bytes,
            Reservation = H::Reservation,
            Transfer = H::Transfer,
        >
{
}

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

pub(crate) struct Loaded<H: Host> {
    revision: recovery::DownloadRevision,
    previous: Option<recovery::Blob>,
    pub path: String,
    transfer: H::Transfer,
    pub(crate) content: sync_content::blob::VerifiedContent<H::Bytes>,
    ciphertext: Option<H::Bytes>,
    // Snapshot the prepared merge before awaiting host I/O without copying file buffers.
    merge: RefCell<Option<Rc<Prepared<H::Bytes>>>>,
}

pub struct Payload<H: Host> {
    blobs: RefCell<HashMap<String, Rc<Loaded<H>>>>,
    copies: RefCell<HashMap<String, H::Bytes>>,
    pub(super) reservation: H::Reservation,
    pub(super) verification_limit: Option<u32>,
}

impl<H: Host> Payload<H> {
    pub(crate) fn blob(&self, id: &str) -> Result<Rc<Loaded<H>>, H::Error> {
        self.blobs
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| H::invalid("Missing prepared pull content"))
    }
}

/// The slots of one pull. Each slot owns its reservation and content.
pub(crate) struct Payloads<H: Host> {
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

    pub async fn reserve(&self, slot: usize, bytes: WorkingBytes) -> Result<(), H::Error> {
        let reservation = self.host.reserve(bytes.0).await?;
        self.open_slot(slot, reservation, None);
        Ok(())
    }

    pub(super) fn open_slot(
        &self,
        slot: usize,
        reservation: H::Reservation,
        verification_limit: Option<u32>,
    ) {
        let payload = Payload {
            reservation,
            verification_limit,
            blobs: RefCell::default(),
            copies: RefCell::default(),
        };
        self.slots.borrow_mut().insert(slot, Rc::new(payload));
    }

    pub fn release(&self, slot: usize) {
        // A suspended consumer can still own this payload. Its buffers
        // precede the reservation in drop order.
        let payload = self.slots.borrow_mut().remove(&slot);
        drop(payload);
    }

    /// Downloads and the local files that conflict copies or merges may read.
    pub async fn estimate(
        &self,
        downloads: WorkingBytes,
        paths: &[String],
    ) -> Result<WorkingBytes, H::Error> {
        let mut bytes = downloads;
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
        if !self.host.exists(path).await? {
            return Ok(None);
        }
        self.host
            .hash_file(path, &payload.reservation)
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

    /// Restrict a platform target to its own application slot.
    pub(crate) fn prepared(self: &Rc<Self>, slot: usize) -> PreparedSlot<H> {
        PreparedSlot {
            content: self.clone(),
            slot,
        }
    }
}

/// A write sees only the slot reserved for its application. Keep host buffers
/// in their original representation and release map borrows before file I/O.
pub struct PreparedSlot<H: Host> {
    content: Rc<Payloads<H>>,
    slot: usize,
}
