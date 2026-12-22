//! Vault reads and writes shared by native and Wasm sync clients.
//!
//! Hosts implement [`Writer`] and [`VaultContent`] for their own buffers and
//! filesystem primitives. This crate checks path protection, selects conditional
//! writes and stages verified downloads. The caller owns locks and journals.
mod compare;
mod content;
mod install;
pub mod staging;
mod write;

pub use compare::{can_replace_text, matches_partial_write};
pub use content::{VaultContent, merge_working_bytes};
pub use install::ContentInstaller;
pub use write::{
    binary, conflict_copy, create, parents, remove, remove_if, rename, rename_if, replace, respell,
    writable, write,
};

use staging::StagedWrite;
use sync_content::blob::VerifiedContent;
use sync_platform::Bytes;
use sync_resources::memory::Hold;

/// The exact local bytes or decoded text a conditional replacement must match.
pub enum Expected<'a, B, T> {
    Bytes(&'a B),
    Text(&'a T),
}

/// Host primitives used by the vault operations. A conditional create or
/// replacement returns `None` only when the primitive is unavailable.
/// `Some(false)` means the host declined the write and is final.
#[allow(async_fn_in_trait)]
pub trait Writer {
    type Error;
    type Bytes: Bytes;
    type Text: PartialEq;
    fn invalid(message: &str) -> Self::Error;
    fn protected(&self, path: &str) -> Result<bool, Self::Error>;
    /// Strict UTF-8, preserving an initial BOM and all line endings.
    fn decode(bytes: &Self::Bytes) -> Option<Self::Text>;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn mkdir(&self, path: &str) -> Result<(), Self::Error>;
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// Prepare a verified download without changing the destination. Hosts
    /// with whole-buffer APIs defer the write until publication.
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a VerifiedContent<Self::Bytes>,
    ) -> Result<impl StagedWrite<Error = Self::Error> + 'a, Self::Error>
    where
        Self: Sized,
    {
        Ok(write::buffered_download(self, path, content))
    }
    async fn binary(&self, path: &str, bytes: &Self::Bytes) -> Result<(), Self::Error>;
    async fn text(&self, path: &str, text: &Self::Text) -> Result<(), Self::Error>;
    async fn rename(&self, from: &str, to: &str) -> Result<(), Self::Error>;
    async fn remove(&self, path: &str) -> Result<(), Self::Error>;
    async fn create(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
    ) -> Result<Option<bool>, Self::Error>;
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Self::Bytes, Self::Text>,
        text: &Self::Text,
    ) -> Result<Option<bool>, Self::Error>;
    /// Hosts with non-cancellable writes carry the hold until settlement.
    async fn create_held(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
        _hold: Hold,
    ) -> Result<Option<bool>, Self::Error> {
        self.create(path, bytes, operation).await
    }
    /// Conditional create with a live, size-bounded readback. Only return
    /// true after hashing the destination against the authenticated SHA-256.
    /// None permits the usual create + separate verification path and must
    /// never be returned once a write has been attempted.
    async fn create_verified_held(
        &self,
        _path: &str,
        _bytes: &Self::Bytes,
        _sha256: &str,
        _hold: Hold,
    ) -> Result<Option<bool>, Self::Error> {
        Ok(None)
    }
    /// Binary replacements require a recoverable capture of the original.
    async fn replace_binary_held(
        &self,
        _path: &str,
        _expected: &str,
        _bytes: &Self::Bytes,
        _operation: &str,
        _source_limit: u32,
        _hold: Hold,
    ) -> Result<Option<bool>, Self::Error> {
        Ok(None)
    }
    async fn replace_held(
        &self,
        path: &str,
        expected: &Expected<'_, Self::Bytes, Self::Text>,
        text: &Self::Text,
        _hold: Hold,
    ) -> Result<Option<bool>, Self::Error> {
        self.replace(path, expected, text).await
    }
}

#[cfg(any(test, feature = "test-support"))]
pub mod test_support;
