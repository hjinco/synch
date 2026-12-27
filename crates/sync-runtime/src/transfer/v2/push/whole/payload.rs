//! Push owns the retry cache and retains verified ciphertext for merge bases.
//! Reuse a captured edit when available and verify a fresh read otherwise.
use std::cell::RefCell;
use sync_content::upload::{self, Host as ContentHost, Mode, Prepared};
use sync_platform::Bytes;
use sync_resources::memory::Reservation;

use super::uploads::{PublicationProof, ReadyContent, Transfer};
use crate::transfer::v2::push::whole::admission::UploadResult;
use sync_content::blob::{LogicalBytes, WholeV2Sizes};
use sync_protocol::transport::v2::Uploaded;

/// Size used for admission, plus the observed timestamp when the host has one.
#[derive(Clone, Copy, Default)]
pub struct SourceInfo {
    pub bytes: Option<LogicalBytes>,
    pub mtime: Option<f64>,
}

pub fn upload_fits<B: Bytes + Clone, E>(
    budget: &sync_resources::memory::ByteBudget<B, E>,
    size: f64,
) -> bool {
    if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&size) || size.fract() != 0. {
        return false;
    }
    let sizes = WholeV2Sizes::for_upload(LogicalBytes(size));
    u32::try_from(sizes.stored().0).is_ok()
        && budget.fits_whole_file(
            sizes.upload_working_bytes().0 as u64,
            sync_resources::memory::Purpose::Other,
        )
}

#[allow(async_fn_in_trait)]
pub trait Host: ContentHost + sync_content::ports::Read {
    type Reservation: Reservation<Error = Self::Error>;
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, Self::Error>;

    fn uses_snapshot(&self) -> bool {
        false
    }
    fn deferred_snapshot(&self, _error: &Self::Error) -> bool {
        false
    }

    /// A captured source must match the authenticated hash and the admitted stat.
    async fn read_source(
        &self,
        path: &str,
        _source: SourceInfo,
        _expected_hash: &str,
        encrypt: bool,
        hold: sync_resources::memory::Hold,
    ) -> Result<upload::SourceData<Self::Bytes>, Self::Error> {
        if encrypt {
            self.read_held(path, hold)
                .await
                .map(upload::SourceData::Bytes)
        } else {
            self.read_for_verification(path, hold).await
        }
    }

    /// Hosts with stable sequential reads may return the digest directly.
    async fn read_for_verification(
        &self,
        path: &str,
        hold: sync_resources::memory::Hold,
    ) -> Result<upload::SourceData<Self::Bytes>, Self::Error> {
        self.read_held(path, hold)
            .await
            .map(upload::SourceData::Bytes)
    }

    /// Uploads the ciphertext of the file at `path`.
    async fn upload(
        &self,
        blob_id: &str,
        path: &str,
        bytes: Self::Bytes,
        hold: sync_resources::memory::Hold,
        transfer: &Self::Transfer,
    ) -> Result<Uploaded, Self::Error>;

    fn retry_cache(&self) -> &sync_resources::memory::CiphertextCache<Self::Bytes, Self::Error>;
}

/// What one upload needs to know about its mutation.
pub(in crate::transfer::v2::push) struct Request<'a> {
    pub path: &'a str,
    pub identity: sync_content::ContentIdentity<'a>,
    pub metadata: &'a str,
    pub source: SourceInfo,
}

/// One file's upload. It holds the reservation until released.
pub(in crate::transfer::v2::push) struct Upload<H: Host> {
    host: H,
    path: String,
    source: SourceInfo,
    blob_id: String,
    hash: String,
    metadata: String,
    pub transfer: H::Transfer,
    bytes: RefCell<Option<H::Bytes>>,
    reservation: H::Reservation,
}

impl<H: Host> Upload<H> {
    pub async fn reserve(
        host: H,
        request: Request<'_>,
        transfer: H::Transfer,
    ) -> Result<Self, H::Error> {
        let estimate = WholeV2Sizes::for_upload(request.source.bytes.unwrap_or_default())
            .upload_working_bytes();
        let reservation = host.reserve(estimate.0).await?;
        Ok(Self {
            host,
            path: request.path.into(),
            source: request.source,
            blob_id: request.identity.blob_id().into(),
            hash: request.identity.hash().into(),
            metadata: request.metadata.into(),
            reservation,
            transfer,
            bytes: RefCell::default(),
        })
    }

    /// Called on successful staging. Bind the result to the bytes this
    /// transfer verified, independently of the pending database row.
    pub(in crate::transfer::v2::push) fn ready(
        &self,
        request: &super::Request,
        proof: PublicationProof,
    ) -> ReadyContent {
        ReadyContent {
            mutation_id: request.mutation_id.clone(),
            entry_id: request.entry_id.clone(),
            base_revision: request.mutation.base_revision,
            reference: sync_content::ContentRef::WholeV2(self.blob_id.clone()),
            hash: self.hash.clone(),
            proof,
        }
    }

    /// Verified ciphertext that a commit may keep as the next merge base.
    pub fn ciphertext(&self) -> Option<H::Bytes> {
        self.bytes.borrow().clone()
    }

    pub fn release(&self) {
        self.bytes.borrow_mut().take();
        self.reservation.release();
    }
}

impl<H: Host> Transfer for Upload<H> {
    type Error = H::Error;
    fn cached(&self, vault: &str) -> bool {
        let retained = self
            .host
            .retry_cache()
            .get(vault, &self.blob_id, &self.metadata);
        let found = retained.is_some();
        *self.bytes.borrow_mut() = retained;
        found
    }
    async fn verify(&self, encrypt: bool) -> Result<UploadResult, H::Error> {
        let mode = if encrypt {
            Mode::Encrypt {
                blob_id: &self.blob_id,
            }
        } else {
            Mode::VerifyOnly
        };
        let request = upload::Request {
            source: upload::ContentSource {
                read: async || {
                    let hold = self.reservation.pin()?;
                    self.host
                        .read_source(&self.path, self.source, &self.hash, encrypt, hold)
                        .await
                },
                expected_hash: &self.hash,
            },
            mode,
        };
        // A snapshot mismatch is also a stale-local error. Classify it before
        // admission can immediately requeue the same unstable file.
        let prepared = match upload::prepare(&self.host, request, &self.reservation, &self.transfer)
            .await
        {
            Err(error) if self.host.deferred_snapshot(&error) => return Ok(UploadResult::Deferred),
            result => result?,
        };
        match prepared {
            Prepared::Encrypted(bytes) => {
                *self.bytes.borrow_mut() = Some(bytes);
                Ok(UploadResult::Ready(()))
            }
            Prepared::Verified => Ok(UploadResult::Ready(())),
            Prepared::Changed { hash, sizes } => Ok(UploadResult::Changed { hash, sizes }),
        }
    }
    async fn upload(&self) -> Result<UploadResult, H::Error> {
        let hold = self.reservation.pin()?;
        let bytes = self
            .bytes
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Upload needs a verified encrypted payload."))?;
        Ok(
            match self
                .host
                .upload(&self.blob_id, &self.path, bytes, hold, &self.transfer)
                .await?
            {
                Uploaded::Ready => UploadResult::Ready(()),
                Uploaded::Quota => UploadResult::Quota,
            },
        )
    }
    fn finish(&self, vault: &str, retain: bool) {
        if !retain {
            self.bytes.borrow_mut().take();
        }
        if let Some(bytes) = self.bytes.borrow().as_ref() {
            self.host
                .retry_cache()
                .put(vault, &self.blob_id, &self.metadata, bytes);
        }
    }
}

#[cfg(test)]
pub(in crate::transfer::v2::push) mod fixture;
#[cfg(test)]
mod tests;
