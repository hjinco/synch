//! Push content on host primitives. Rust decides how to read, verify,
//! encrypt and upload one file. Plaintext and ciphertext stay in host buffers.

use std::cell::RefCell;

use sync_platform::{Bytes, Crypto};

use super::{
    uploads::Transfer,
    workspace::{Sizes, UploadResult},
};
use crate::crypto::{self, Cipher, encrypted_blob_size};

#[allow(async_fn_in_trait)]
pub trait Host {
    type Error;
    type Bytes: Bytes + Clone;
    type Reservation;
    type Transfer;
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn invalid(message: &str) -> Self::Error;
    fn cipher(&self) -> &Cipher<Self::Crypto>;

    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation, Self::Error>;
    fn retain(&self, reservation: &Self::Reservation, bytes: f64) -> Result<(), Self::Error>;
    fn release(&self, reservation: &Self::Reservation);

    /// The chunk size when the host streams a file of `size` bytes, or `None`
    /// when it reads the whole file.
    async fn chunked(&self, size: f64) -> Result<Option<f64>, Self::Error>;
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;
    /// Hashes a streamed file.
    async fn hash_stream(&self, path: &str, size: f64) -> Result<String, Self::Error>;
    /// Hashes and encrypts a streamed file in one pass.
    async fn seal_stream(
        &self,
        path: &str,
        size: f64,
        blob_id: &str,
    ) -> Result<(String, Self::Bytes), Self::Error>;

    async fn begin(&self, transfer: &Self::Transfer, stage: &str) -> Result<(), Self::Error>;
    fn end(&self, transfer: &Self::Transfer, stage: &str, ok: bool);
    fn observe(&self, transfer: &Self::Transfer, plaintext_bytes: f64);
    /// Uploads the ciphertext of the file at `path`.
    async fn upload(
        &self,
        blob_id: &str,
        path: &str,
        bytes: &Self::Bytes,
        transfer: &Self::Transfer,
    ) -> Result<Uploaded, Self::Error>;

    /// Ciphertext a failed commit left behind for this blob and metadata.
    fn retained(&self, blob_id: &str, metadata: &str) -> Option<Self::Bytes>;
    fn retain_blob(&self, blob_id: &str, metadata: &str, bytes: &Self::Bytes);
}

/// The server's answer to one blob upload.
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Uploaded {
    Ready,
    Quota,
    TooLarge,
}

/// The stored size of a blob. Files may exceed 4 GiB, so this does not
/// count in `usize`, which is 32 bits in Wasm.
pub fn sizes(plaintext_bytes: f64) -> Sizes {
    Sizes {
        plaintext_bytes,
        stored_bytes: plaintext_bytes as u64 + encrypted_blob_size(0) as u64,
    }
}

/// Working memory for one upload. Both paths allow for an HTTP body copy.
/// Streaming holds two chunk buffers. A whole read can hold the input,
/// ciphertext and envelope together.
pub fn working_bytes(sizes: &Sizes, chunk: Option<f64>) -> f64 {
    let stored = sizes.stored_bytes as f64;
    match chunk {
        Some(chunk) => 2.0 * stored + 2.0 * chunk,
        None => sizes.plaintext_bytes + 3.0 * stored,
    }
}

fn oversized(sizes: &Sizes, limit: u64) -> Option<UploadResult> {
    (limit > 0 && sizes.stored_bytes > limit).then_some(UploadResult::TooLarge {
        stored_bytes: sizes.stored_bytes,
    })
}

/// What one upload needs to know about its mutation.
pub struct Request<'a> {
    pub path: &'a str,
    pub blob_id: &'a str,
    pub hash: &'a str,
    pub metadata: &'a str,
    /// The plaintext size, when the host knows it before reading.
    pub plaintext_bytes: Option<f64>,
    pub limit: u64,
}

/// One file's upload. It holds the reservation until released.
pub struct Upload<H: Host> {
    host: H,
    path: String,
    blob_id: String,
    hash: String,
    metadata: String,
    limit: u64,
    /// Streaming chunk size and the known sizes, when the host streams.
    stream: Option<(f64, Sizes)>,
    reservation: H::Reservation,
    pub transfer: H::Transfer,
    bytes: RefCell<Option<H::Bytes>>,
}

impl<H: Host> Upload<H> {
    pub async fn reserve(
        host: H,
        request: Request<'_>,
        transfer: H::Transfer,
    ) -> Result<Self, H::Error> {
        let known = request.plaintext_bytes.map(sizes);
        let chunk = match &known {
            Some(sizes) => host.chunked(sizes.plaintext_bytes).await?,
            None => None,
        };
        let estimate = working_bytes(known.as_ref().unwrap_or(&sizes(0.0)), chunk);
        let reservation = host.reserve(estimate).await?;
        Ok(Self {
            host,
            path: request.path.into(),
            blob_id: request.blob_id.into(),
            hash: request.hash.into(),
            metadata: request.metadata.into(),
            limit: request.limit,
            stream: chunk.zip(known),
            reservation,
            transfer,
            bytes: RefCell::default(),
        })
    }

    /// Verified ciphertext that a commit may keep as the next merge base.
    pub fn ciphertext(&self) -> Option<H::Bytes> {
        self.bytes.borrow().clone()
    }

    pub fn release(&self) {
        self.bytes.borrow_mut().take();
        self.host.release(&self.reservation);
    }

    async fn stage<T>(
        &self,
        stage: &str,
        work: impl AsyncFnOnce() -> Result<T, H::Error>,
        ok: impl FnOnce(&T) -> bool,
    ) -> Result<T, H::Error> {
        self.host.begin(&self.transfer, stage).await?;
        match work().await {
            Ok(value) => {
                self.host.end(&self.transfer, stage, ok(&value));
                Ok(value)
            }
            Err(error) => {
                self.host.end(&self.transfer, stage, false);
                Err(error)
            }
        }
    }

    fn changed(hash: String, sizes: Sizes) -> UploadResult {
        UploadResult::Changed { hash, sizes }
    }

    /// Verifies the exact bytes used for encryption, including on retries
    /// where the server already has the encrypted object. No plaintext
    /// leaves this function.
    async fn prepare(&self, encrypt: bool) -> Result<UploadResult, H::Error> {
        let host = &self.host;
        let (path, blob, expected) = (
            self.path.as_str(),
            self.blob_id.as_str(),
            self.hash.as_str(),
        );
        if let Some((_, sizes)) = &self.stream {
            let too_large = oversized(sizes, self.limit);
            let size = sizes.plaintext_bytes;
            if encrypt && too_large.is_none() {
                let (hash, sealed) = self
                    .stage(
                        "encrypt",
                        async || host.seal_stream(path, size, blob).await,
                        |_| true,
                    )
                    .await?;
                if hash != expected {
                    return Ok(Self::changed(hash, sizes.clone()));
                }
                *self.bytes.borrow_mut() = Some(sealed);
                return Ok(UploadResult::Ready);
            }
            let hash = self
                .stage(
                    "verify",
                    async || host.hash_stream(path, size).await,
                    |h| h == expected,
                )
                .await?;
            if hash != expected {
                return Ok(Self::changed(hash, sizes.clone()));
            }
            // Without encryption, any retained ciphertext is the upload.
            return Ok(too_large.unwrap_or(UploadResult::Ready));
        }
        let (bytes, sizes) = self
            .stage(
                "read",
                async || {
                    let bytes = host.read(path).await?;
                    let sizes = sizes(bytes.len() as f64);
                    host.observe(&self.transfer, sizes.plaintext_bytes);
                    host.retain(&self.reservation, working_bytes(&sizes, None))?;
                    Ok((bytes, sizes))
                },
                |_| true,
            )
            .await?;
        let (hash, bytes) = self
            .stage(
                "verify",
                async || host.hash(bytes).await,
                |(h, _)| h == expected,
            )
            .await?;
        if hash != expected {
            return Ok(Self::changed(hash, sizes));
        }
        if let Some(too_large) = oversized(&sizes, self.limit) {
            return Ok(too_large);
        }
        if encrypt {
            let sealed = self
                .stage(
                    "encrypt",
                    async || {
                        host.cipher()
                            .encrypt_blob(&bytes, blob)
                            .await
                            .map_err(cipher_error::<H>)
                    },
                    |_| true,
                )
                .await?;
            *self.bytes.borrow_mut() = Some(sealed);
        }
        Ok(UploadResult::Ready)
    }
}

fn cipher_error<H: Host>(error: crypto::Error<H::Error>) -> H::Error {
    match error {
        crypto::Error::Host(error) => error,
        crypto::Error::Format(message) => H::invalid(&message),
    }
}

impl<H: Host> Transfer for Upload<H> {
    type Error = H::Error;
    fn cached(&self) -> Result<bool, H::Error> {
        let retained = self.host.retained(&self.blob_id, &self.metadata);
        let found = retained.is_some();
        *self.bytes.borrow_mut() = retained;
        Ok(found)
    }
    async fn verify(&self, encrypt: bool) -> Result<UploadResult, H::Error> {
        self.prepare(encrypt).await
    }
    async fn upload(&self) -> Result<UploadResult, H::Error> {
        let bytes = self
            .bytes
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Upload needs a verified encrypted payload."))?;
        Ok(
            match self
                .host
                .upload(&self.blob_id, &self.path, &bytes, &self.transfer)
                .await?
            {
                Uploaded::Ready => UploadResult::Ready,
                Uploaded::Quota => UploadResult::Quota,
                Uploaded::TooLarge => UploadResult::TooLarge {
                    stored_bytes: bytes.len() as u64,
                },
            },
        )
    }
    fn finish(&self, retain: bool) -> Result<(), H::Error> {
        if !retain {
            self.bytes.borrow_mut().take();
        }
        if let Some(bytes) = self.bytes.borrow().as_ref() {
            self.host.retain_blob(&self.blob_id, &self.metadata, bytes);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
