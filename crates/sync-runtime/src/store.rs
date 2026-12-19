//! The persisted entry record and every operation on it. Hosts supply
//! indexed reads, snapshot scans and transactions over IndexedDB or SQLite.

mod ops;
mod query;
pub mod read;
mod record;
mod rows;
mod validation;
pub(crate) use rows::sort_by_update;

use crate::mutation::BlockedReason;
pub use crate::mutation::RevisionInfo;
use serde::{Deserialize, Serialize};

pub use ops::{Deferred, Op, Plan, PushWrite, Reconcile};
pub use query::Query;
pub use record::{Mutation, Progress, Record, Status, count};
pub(crate) use rows::UploadPhase;
pub mod connection;
pub use rows::{BaseRow, EntryRow, PendingRow, ReconcileState, RemoteRow, StateInput, StateRow};

/// Capture the store and its coordinator together before any host call can
/// replace the attachment. The operation epoch guards subsequent awaits.
#[allow(async_fn_in_trait)]
pub trait SessionStore: Clone {
    type Error;
    fn missing() -> Self::Error;
    fn changed() -> Self::Error;
    fn tables(&self) -> &impl Tables<Error: Into<Self::Error>>;
    fn deferred(&self) -> bool;
    /// Isolated v3 readers cannot run the normal pre-scan recovery pass.
    async fn has_write_journals(&self) -> Result<bool, Self::Error>;
    async fn cursor(&self) -> Result<u64, Self::Error>;
    async fn checkpoint(&self, cursor: u64) -> Result<(), Self::Error>;
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>, Self::Error>;
}

/// Ciphertext kept as the merge base for an accepted remote revision.
pub struct RemoteBlob<B> {
    pub blob_id: String,
    pub hash: String,
    pub entry_id: String,
    pub bytes: B,
    pub cached_at: f64,
}

/// Shared across transaction retries and the host's deferred decision callback.
pub type RemoteBlobs<B> = std::rc::Rc<[Option<RemoteBlob<B>>]>;

pub fn remote_blob<B>(
    blobs: &[Option<RemoteBlob<B>>],
    index: usize,
) -> Result<&RemoteBlob<B>, Invalid> {
    blobs
        .get(index)
        .and_then(Option::as_ref)
        .ok_or_else(|| Invalid("Missing transaction blob".into()))
}

/// Commit entries and their selected ciphertext in one transaction.
/// Blob indices in the plan refer to the original positions, including empty slots.
#[allow(async_fn_in_trait)]
pub trait RemoteWrites {
    type Error;
    type Bytes;
    async fn commit_remote(
        &self,
        op: Op,
        blobs: RemoteBlobs<Self::Bytes>,
    ) -> Result<bool, Self::Error>;
}

/// How a host finds records. Each lookup returns zero or more records.
#[derive(Clone, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Lookup {
    Id(String),
    /// The record whose visible local path is this one.
    LocalPath(String),
    /// The record whose visible remote path is this one.
    RemotePath(String),
    MutationId(String),
    /// Pending, not blocked, mutations ordered by creation time and entry ID,
    /// skipping `exclude` before applying `limit`.
    Pending {
        limit: Option<u32>,
        exclude: Vec<String>,
    },
    /// V2 size warnings in queue order. Page independently of pending uploads.
    SizeBlocked {
        limit: u32,
        exclude: Vec<String>,
    },
    /// Blocked mutations with this reason.
    Blocked(String),
    /// Unfinished v3 installations, ordered by entry ID after an exclusive bound.
    Installing {
        after: String,
        limit: u32,
    },
    All,
}

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Reads {
    /// The operation's name, for diagnostics. Stores ignore it.
    pub op: &'static str,
    pub entries: Vec<Lookup>,
    /// Blobs whose hash the transaction checks.
    pub blobs: Vec<String>,
}

/// Hosts delete `remove` and then put `put` and the selected `blobs`, in one
/// transaction. A removed record may reappear in `put` when it releases a
/// unique path to another. `progress` is the change in sync progress counts.
#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Writes {
    /// Retire only superseded manifest mutations, including receipt echoes.
    #[serde(rename = "retireUploads", skip_serializing_if = "Vec::is_empty")]
    pub retire_uploads: Vec<(String, String)>,
    pub remove: Vec<String>,
    pub put: Vec<Record>,
    /// Indices of the blobs supplied with the operation.
    pub blobs: Vec<usize>,
    pub progress: Progress,
}

impl Writes {
    /// Resolve every selected slot before applying any changes. Slots refer to
    /// the original input, which can contain gaps and rejected revisions.
    pub fn resolve_blobs<C, E, B>(&self, resolve: impl FnMut(usize) -> Result<B, E>) -> Result<C, E>
    where
        C: FromIterator<B>,
    {
        self.blobs.iter().copied().map(resolve).collect()
    }
}

#[derive(Debug, PartialEq)]
pub struct Invalid(pub String);

/// Columns needed for a read-only pass over the entry table.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ScanFields {
    Reconcile,
    Local,
    Remote,
    RemotePaths,
}

/// The store primitives. A transaction reads `plan.reads()`, calls
/// `plan.decide` synchronously and applies the writes, because IndexedDB
/// commits a transaction at the next await that is not one of its own
/// requests. Returns whether the plan chose to write.
#[allow(async_fn_in_trait)]
pub trait Tables {
    type Error: From<Invalid>;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, Self::Error>;
    /// Project each page before reading the next, preserving snapshot order.
    async fn scan<T: 'static>(
        &self,
        _fields: ScanFields,
        project: fn(&Record) -> Option<T>,
    ) -> Result<Vec<T>, Self::Error> {
        let rows = read_checked(self, &[Lookup::All]).await?;
        Ok(rows
            .into_iter()
            .flatten()
            .filter_map(|r| project(&r))
            .collect())
    }
    async fn transact(&self, plan: Plan) -> Result<bool, Self::Error>;
    /// Upload parts belong to one pending mutation. Discard them atomically
    /// when the entry is removed or its pending mutation changes.
    async fn upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
    ) -> Result<Option<String>, Self::Error>;
    /// Compare and swap a bounded record only while this edit still owns it.
    async fn write_upload_part(
        &self,
        entry: &str,
        mutation: &str,
        part: &str,
        expected: Option<&str>,
        value: &str,
    ) -> Result<bool, Self::Error>;
}

pub async fn run<S: Tables>(store: &S, op: Op) -> Result<bool, S::Error> {
    store.transact(Plan::new(op)).await
}

/// Read the local file occupying this path, including its original spelling.
pub async fn local_at<S: Tables>(
    store: &S,
    path: &str,
) -> Result<Option<crate::mutation::Row>, S::Error> {
    let rows = read_checked(store, &Query::LocalAt(path.into()).lookups()).await?;
    Ok(query::local_row(&mut rows.into_iter()))
}

pub(crate) async fn by_id<S: Tables>(
    store: &S,
    id: impl Into<String>,
) -> Result<Option<Record>, S::Error> {
    let rows = read_checked(store, &[Lookup::Id(id.into())]).await?;
    Ok(rows.into_iter().flatten().next())
}

pub(crate) async fn states<S: Tables>(
    store: &S,
    ids: &[&str],
) -> Result<Vec<Option<StateRow>>, S::Error> {
    let lookups: Vec<_> = ids.iter().map(|id| Lookup::Id((*id).into())).collect();
    Ok(read_checked(store, &lookups)
        .await?
        .into_iter()
        .map(|found| found.into_iter().next().map(|r| r.state()))
        .collect())
}

pub(crate) async fn local_rows<S: Tables>(
    store: &S,
) -> Result<Vec<crate::mutation::Row>, S::Error> {
    let mut locals = store.scan(ScanFields::Local, Record::local).await?;
    rows::sort_by_update(&mut locals, |r| (r.updated_at, &r.entry_id));
    Ok(locals)
}

pub async fn remote_rows<S: Tables>(store: &S) -> Result<Vec<crate::mutation::Row>, S::Error> {
    let mut rows = store
        .scan(ScanFields::Remote, |r| {
            r.remote().map(crate::mutation::Row::from)
        })
        .await?;
    rows::sort_by_update(&mut rows, |r| (r.updated_at, &r.entry_id));
    Ok(rows)
}

pub async fn entry_id_for_path<S: Tables>(
    store: &S,
    path: String,
) -> Result<Option<String>, S::Error> {
    Ok(query(store, read::EntryAt(path)).await?.map(|r| r.entry_id))
}

/// Keep one result per input, including missing and locally renamed paths.
pub(crate) async fn entry_ids_for_paths<S: Tables>(
    store: &S,
    paths: &[String],
) -> Result<Vec<Option<String>>, S::Error> {
    let lookups: Vec<_> = paths
        .iter()
        .flat_map(|path| query::entry_lookups(path))
        .collect();
    let mut rows = read_checked(store, &lookups).await?.into_iter();
    Ok(paths
        .iter()
        .map(|path| query::entry_at(path, &mut rows).map(|row| row.entry_id))
        .collect())
}

pub async fn path_for_entry<S: Tables>(store: &S, id: String) -> Result<Option<String>, S::Error> {
    let rows = read_checked(store, &[Lookup::Id(id)]).await?;
    Ok(rows
        .into_iter()
        .flatten()
        .next()
        .and_then(|r| r.entry()?.path))
}

fn first_pending() -> Lookup {
    Lookup::Pending {
        limit: Some(1),
        exclude: vec![],
    }
}

pub async fn has_pending<S: Tables>(store: &S) -> Result<bool, S::Error> {
    let rows = read_checked(store, &[first_pending()]).await?;
    Ok(rows[0].iter().any(|row| row.pending().is_some()))
}

fn blocked_lookups() -> impl Iterator<Item = Lookup> {
    BlockedReason::ALL
        .into_iter()
        .map(|reason| Lookup::Blocked(reason.as_str().into()))
}

/// Check all mutation queues in one host read before opening a read-only replica.
/// Only existence matters. Avoid serializing pending metadata into query results.
pub(crate) async fn has_local_changes<S: Tables>(store: &S) -> Result<bool, S::Error> {
    let lookups: Vec<_> = std::iter::once(first_pending())
        .chain(blocked_lookups())
        .collect();
    let rows = read_checked(store, &lookups).await?;
    Ok(rows.iter().any(|matches| !matches.is_empty()))
}

pub(crate) async fn read_checked<S: Tables + ?Sized>(
    store: &S,
    lookups: &[Lookup],
) -> Result<Vec<Vec<Record>>, S::Error> {
    let rows = store.read(lookups).await?;
    if rows.len() != lookups.len() {
        return Err(Invalid("Store returned the wrong number of rows.".into()).into());
    }
    for record in rows.iter().flatten() {
        record.validate_v3()?;
    }
    Ok(rows)
}

/// Each request fixes its output type. Convert rows to domain types after the read.
///
/// ```compile_fail,E0308
/// use sync_runtime::store::{query, read, EntryRow, Tables};
/// async fn wrong_row<S: Tables>(store: &S) -> Result<Option<EntryRow>, S::Error> {
///     query(store, read::remote("note".into())).await
/// }
/// ```
pub async fn query<S: Tables, Q: read::Read>(store: &S, query: Q) -> Result<Q::Output, S::Error> {
    query.execute(store).await
}

#[cfg(test)]
pub(crate) mod fixture;
#[cfg(test)]
mod tests;
