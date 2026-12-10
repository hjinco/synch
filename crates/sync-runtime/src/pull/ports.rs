#![allow(async_fn_in_trait)]
use super::*;
use crate::coordinator::Coordinator;

pub trait SelectionStore {
    type Error;
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error>;
    fn needs_scan(&self) -> bool;
    fn remember(&self, pending: bool);
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error>;
}
pub trait Store: SelectionStore {
    fn invalid(message: &str) -> Self::Error;
    async fn cursor(&self) -> Result<u64, Self::Error>;
    async fn checkpoint(&self, cursor: u64) -> Result<(), Self::Error>;
    async fn entry(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn owner(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn remote(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn remotes(&self) -> Result<Vec<Row>, Self::Error>;
    async fn local(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, Self::Error>;
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, Self::Error>;
    async fn mutations(&self) -> Result<Vec<Pending>, Self::Error>;
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, Self::Error>;
    async fn save_markers(&self, files: &[Marker]) -> Result<(), Self::Error>;
    async fn remove_markers(&self, ids: &[String]) -> Result<(), Self::Error>;
    async fn recover(&self, state: &Coordinator) -> Result<(), Self::Error>;
}
pub trait Listing: Store {
    async fn authorize(&self) -> Result<(), Self::Error>;
    async fn list(&self, request: &Request) -> Result<Page, Self::Error>;
    async fn decrypt(&self, state: &State) -> Result<Metadata, Self::Error>;
    async fn progress(&self, progress: &Progress) -> Result<(), Self::Error>;
    fn behind(&self) -> Self::Error;
    fn waiting(&self, ids: &[String]) -> Self::Error;
    fn check(&self) -> Result<(), Self::Error>;
    fn changed(&self) -> Result<(), Self::Error>;
    fn rollback(&self, event: Rollback<'_>) -> Result<(), Self::Error>;
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, Self::Error>;
    fn managed(&self, path: &str) -> Result<bool, Self::Error>;
    async fn same(&self, a: &str, b: &str) -> Result<bool, Self::Error>;
}
/// A stale plan needs a fresh snapshot. A file race also needs the observed
/// paths recorded as local edits after the application releases its locks.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum LocalFailure {
    Other,
    Stale,
    FilesChanged,
}

pub trait Workspace: Listing {
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, Self::Error>;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    /// The host's local time, for naming conflict copies.
    fn local_time(&self) -> Result<crate::rules::LocalTime, Self::Error>;
    fn local_failure(&self, error: &Self::Error) -> LocalFailure;
    fn changed_paths(&self, error: &Self::Error) -> Result<Vec<String>, Self::Error>;
    fn stale(&self) -> Self::Error;
    async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64, Self::Error>;
    async fn reserve(&self, slot: usize, bytes: f64) -> Result<(), Self::Error>;
    fn release(&self, slot: usize);
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, Self::Error>;
    fn local_events(
        &self,
    ) -> Result<impl crate::local::events::Events<Error = Self::Error>, Self::Error>;
    fn local_queued(&self) -> Result<(), Self::Error>;
    async fn content(&self, slot: usize, request: &Download<'_>) -> Result<(), Self::Error>;
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, Self::Error>;
    fn policy(&self) -> Result<String, Self::Error>;
    async fn copy(&self, slot: usize, path: &str, destination: &str) -> Result<(), Self::Error>;
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), Self::Error>;
    async fn apply(
        &self,
        slot: usize,
        application: &Application,
    ) -> Result<AppliedFiles, Self::Error>;
}
