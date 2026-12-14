#![allow(async_fn_in_trait)]
use super::*;
use crate::vault::{Publish, StagedWrite};
use sync_content::ports::Stages;
pub trait WriteGuard<E> {
    /// Revalidate the attachment and rules immediately before each mutation.
    /// A failed replay leaves the journal available to the next attachment.
    fn write_check(&self) -> crate::coordinator::Check<'_, E>;
    fn for_write(&self) -> Result<&Self, E> {
        self.write_check()("recovery")?;
        Ok(self)
    }
    fn invalid(message: &str) -> E;
}

pub trait EntryWrites<E>: WriteGuard<E> {
    async fn run(&self, op: Op) -> Result<(), E>;
}

pub trait JournalIo<E, B>: WriteGuard<E> {
    async fn journal_ids(&self) -> Result<Vec<String>, E>;
    async fn journal(&self, id: &str) -> Result<Option<Stored<B>>, E>;
    async fn put_journal(&self, journal: &Stored<B>) -> Result<(), E>;
    async fn remove_journal(&self, id: &str) -> Result<(), E>;
}

pub trait FileIo:
    crate::vault::VaultContent + Stages<Self::Error> + WriteGuard<Self::Error>
{
    /// The files at `paths` changed while recovery read or wrote them.
    fn changed(&self, paths: Vec<String>) -> Self::Error;
    fn is_changed(&self, error: &Self::Error) -> bool;
    fn local_time(&self, timestamp: f64) -> Result<LocalTime, Self::Error>;

    /// `None` when nothing exists at `path`. Hosts without folders report files.
    async fn kind(&self, path: &str) -> Result<Option<PathKind>, Self::Error>;
    /// Hosts that cannot tell folders from files report `true`.
    async fn folder(&self, path: &str) -> Result<bool, Self::Error>;
    /// Only newly authenticated downloads take this path. Replay and local
    /// conflict copies keep using their existing durable payloads.
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a blob::VerifiedContent<Self::Bytes>,
    ) -> Result<impl StagedWrite<Error = Self::Error> + 'a, Self::Error>
    where
        Self: Sized,
    {
        Ok(Buffered {
            host: self,
            path,
            content,
        })
    }
    /// Creates `path` only if nothing exists there, staged under `operation`.
    async fn write_if_absent(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
    ) -> Result<bool, Self::Error>;
    /// Whether `write_if_absent` is atomic.
    fn creates_atomically(&self) -> bool;
    /// Move the old file into private storage, compare the captured bytes,
    /// and publish only into a vacant path. False means the race is resolved
    /// without installing. Errors leave the operation available to recovery.
    async fn replace_attachment(
        &self,
        _operation: &str,
        _path: &str,
        _expected_hash: &str,
        _target_hash: &str,
        _content: &blob::VerifiedContent<Self::Bytes>,
    ) -> Result<bool, Self::Error> {
        Err(Self::invalid("Attachment replacement is unavailable"))
    }
    /// Release a captured original only after the whole batch commits.
    async fn finish_replacement(&self, _operation: &str) -> Result<(), Self::Error> {
        Err(Self::invalid("Attachment recovery is unavailable"))
    }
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
    fn conflict(&self, event: &Conflict<'_>) -> Result<(), Self::Error>;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
}

struct Buffered<'a, H: FileIo> {
    host: &'a H,
    path: &'a str,
    content: &'a blob::VerifiedContent<H::Bytes>,
}

impl<H: FileIo> StagedWrite for Buffered<'_, H> {
    type Error = H::Error;
    async fn publish(self, mode: Publish<'_>) -> Result<bool, H::Error> {
        let bytes = self.content.bytes();
        match mode {
            Publish::Create(operation) => {
                self.host.write_if_absent(self.path, bytes, operation).await
            }
            Publish::Overwrite => {
                self.host.write(self.path, bytes).await?;
                Ok(true)
            }
        }
    }
}

pub trait BlobIo: Hash + WriteGuard<Self::Error> {
    type Crypto: Crypto<Error = Self::Error, Bytes = Self::Bytes>;

    fn cipher(&self) -> &crypto::Cipher<Self::Crypto>;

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
}

pub trait Host:
    FileIo + BlobIo + JournalIo<Self::Error, Self::Bytes> + EntryWrites<Self::Error>
{
    async fn reserve_exclusive(&self) -> Result<Self::Reservation, Self::Error>;

    /// Selection, remote path rules and host exclusions.
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;

    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, Self::Error>;

    fn queued(&self) -> Result<(), Self::Error>;
}
