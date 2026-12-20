#![allow(async_fn_in_trait)]
use super::*;
use crate::blob::WorkingBytes;
use crate::coordinator::Coordinator;
use sync_vault_store::read;

pub use crate::coordinator::Check;

pub trait PathFilter {
    type Error;
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;
    fn exceeds_max_file_size(&self, _size_bytes: u64) -> Result<bool, Self::Error> {
        Ok(false)
    }
}
pub trait SelectionStore: PathFilter {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error>;
    fn needs_scan(&self) -> bool;
    fn remember(&self, pending: bool);
}
pub trait Lookup: PathFilter {
    fn invalid(message: &str) -> Self::Error;
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, Self::Error>;
}
/// The planner only reads typed rows. It does not decode storage responses.
pub trait ReadStore: Lookup {
    async fn entry(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn owner(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn remote(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, Self::Error>;
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, Self::Error>;
}
/// Both runtime adapters use the same query protocol.
pub trait QueryStore: Lookup {
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, Self::Error>;
    async fn remotes(&self) -> Result<Vec<Row>, Self::Error> {
        self.query(read::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, Self::Error> {
        self.query(read::local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    #[cfg(test)]
    async fn mutations(&self) -> Result<Vec<Pending>, Self::Error> {
        Ok(self
            .query(read::pending())
            .await?
            .into_iter()
            .map(Into::into)
            .collect())
    }
}
impl<I: QueryStore> ReadStore for I {
    async fn entry(&self, id: &str) -> Result<Option<Row>, Self::Error> {
        Ok(self.query(read::entry(id.into())).await?.map(Into::into))
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>, Self::Error> {
        Ok(self
            .query(read::EntryAt(path.into()))
            .await?
            .map(Into::into))
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, Self::Error> {
        Ok(self.query(read::remote(id.into())).await?.map(Into::into))
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, Self::Error> {
        Ok(self.query(read::dirty(id.into())).await?.map(Into::into))
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, Self::Error> {
        Ok(self.query(read::state(id.into())).await?.map(Into::into))
    }
}

pub trait Store: QueryStore + SelectionStore {
    async fn cursor(&self) -> Result<u64, Self::Error>;
    async fn checkpoint(&self, cursor: u64) -> Result<(), Self::Error>;
    async fn save_markers(&self, files: &[Marker]) -> Result<(), Self::Error>;
    async fn remove_markers(&self, ids: &[String]) -> Result<(), Self::Error>;
    async fn recover(
        &self,
        state: &Coordinator,
        check: Check<'_, Self::Error>,
    ) -> Result<(), Self::Error>;
}

/// A stale plan needs a fresh snapshot. A file race also needs the observed
/// paths recorded as local edits after the application releases its locks.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LocalFailure {
    Other,
    Stale,
    FilesChanged,
}

pub trait Listing: Store {
    async fn authorize(&self) -> Result<(), Self::Error>;
    async fn list(&self, request: &Request) -> Result<Page, Self::Error>;
    async fn decrypt(&self, state: &State) -> Result<Metadata, Self::Error>;
    async fn progress(&self, progress: &Progress) -> Result<(), Self::Error>;
    fn behind(&self) -> Self::Error;
    fn waiting(&self, ids: &[String]) -> Self::Error;
    fn changed(&self) -> Result<(), Self::Error>;
}

pub trait Planning: ReadStore {
    fn rollback(&self, event: Rollback<'_>) -> Result<(), Self::Error>;
    fn skipped(&self, _path: &str, _reason: &str) -> Result<(), Self::Error> {
        Ok(())
    }
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, Self::Error>;
    fn managed(&self, path: &str) -> Result<bool, Self::Error>;
    async fn same(&self, a: &str, b: &str) -> Result<bool, Self::Error>;
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, Self::Error>;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    /// The host's local time, for naming conflict copies.
    fn local_time(&self) -> Result<crate::rules::LocalTime, Self::Error>;
}

#[derive(Default)]
pub struct SnapshotSizes {
    pub total: f64,
    pub largest: f64,
}

pub trait PayloadIo: PathFilter {
    fn bulk_window(&self) -> Result<Option<u64>, Self::Error> {
        Ok(None)
    }
    async fn snapshot_sizes(
        &self,
        _paths: &[String],
    ) -> Result<Option<SnapshotSizes>, Self::Error> {
        Ok(None)
    }
    async fn reserve_snapshot(
        &self,
        slot: usize,
        bytes: WorkingBytes,
        _verification_limit: u32,
    ) -> Result<(), Self::Error> {
        self.reserve(slot, bytes).await
    }
    async fn estimate(
        &self,
        downloads: WorkingBytes,
        paths: &[String],
    ) -> Result<WorkingBytes, Self::Error>;
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, Self::Error>;
    async fn content(
        &self,
        slot: usize,
        request: &Download<'_>,
        check: Check<'_, Self::Error>,
    ) -> Result<(), Self::Error>;
    async fn copy(&self, slot: usize, path: &str, destination: &str)
    -> Result<String, Self::Error>;
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, Self::Error>;
    async fn reserve(&self, slot: usize, bytes: WorkingBytes) -> Result<(), Self::Error>;
    fn release(&self, slot: usize);
}

pub trait Preparation: Planning + QueryStore + PayloadIo {
    /// A pending mutation must resolve to the same filename in every time zone.
    fn utc_time(timestamp: f64) -> Result<crate::rules::LocalTime, Self::Error>;
    async fn copy_kind(
        &self,
        slot: usize,
        path: &str,
        check: Check<'_, Self::Error>,
    ) -> Result<Option<crate::recovery::PathKind>, Self::Error>;
    fn local_failure(&self, error: &Self::Error) -> LocalFailure;
    fn stale(&self) -> Self::Error;
    fn local_events(
        &self,
    ) -> Result<impl crate::local::events::Events<Error = Self::Error>, Self::Error>;
    fn local_queued(&self) -> Result<(), Self::Error>;
    fn policy(&self) -> Result<crate::conflict::Policy, Self::Error>;
}

pub trait Workspace: Listing + Preparation {
    fn changed_paths(&self, error: &Self::Error) -> Result<Vec<String>, Self::Error>;
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), Self::Error>;
    async fn apply(
        &self,
        slot: usize,
        application: &Application,
        check: Check<'_, Self::Error>,
    ) -> Result<AppliedFiles, ApplyFailure<Self::Error>>;
}
