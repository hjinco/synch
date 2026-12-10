//! The persisted entry record and every operation on it. Hosts store
//! records as given and supply two primitives, [`Tables`] reads and
//! [`Tables::transact`]. The layout matches the existing IndexedDB and
//! SQLite rows.

mod ops;
mod query;
mod record;
mod rows;

use serde::{Deserialize, Serialize};

pub use ops::{Deferred, Op, Plan, PushWrite, Reconcile};
pub use query::Query;
pub use record::{Mutation, Progress, Record, Status, count};
pub mod connection;
pub use rows::{BaseRow, EntryRow, PendingRow, ReconcileState, RemoteRow, StateRow};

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
    /// Blocked mutations with this reason.
    Blocked(String),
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
    pub remove: Vec<String>,
    pub put: Vec<Record>,
    /// Indices of the blobs supplied with the operation.
    pub blobs: Vec<usize>,
    pub progress: Progress,
}

#[derive(Debug, PartialEq)]
pub struct Invalid(pub String);

/// The store primitives. A transaction reads `plan.reads()`, calls
/// `plan.decide` synchronously and applies the writes, because IndexedDB
/// commits a transaction at the next await that is not one of its own
/// requests. Returns whether the plan chose to write.
#[allow(async_fn_in_trait)]
pub trait Tables {
    type Error: From<Invalid>;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, Self::Error>;
    async fn transact(&self, plan: Plan) -> Result<bool, Self::Error>;
}

pub async fn run<S: Tables>(store: &S, op: Op) -> Result<bool, S::Error> {
    store.transact(Plan::new(op)).await
}

/// Check all mutation queues in one host read before opening a read-only replica.
/// Only existence matters. Avoid serializing pending metadata into query results.
pub(crate) async fn has_local_changes<S: Tables>(store: &S) -> Result<bool, S::Error> {
    let lookups = [
        Lookup::Pending {
            limit: Some(1),
            exclude: vec![],
        },
        Lookup::Blocked("file_too_large".into()),
        Lookup::Blocked("incompatible_path".into()),
    ];
    let rows = store.read(&lookups).await?;
    if rows.len() != lookups.len() {
        return Err(Invalid("Store returned the wrong number of rows.".into()).into());
    }
    Ok(rows.iter().any(|matches| !matches.is_empty()))
}

/// Answers `query` as its row type.
pub async fn query<S: Tables, T: serde::de::DeserializeOwned>(
    store: &S,
    query: Query,
) -> Result<T, S::Error> {
    let rows = store.read(&query.lookups()).await?;
    let value = query.answer(rows)?;
    serde_json::from_value(value).map_err(|e| Invalid(format!("Invalid store row: {e}")).into())
}

#[cfg(test)]
pub(crate) mod fixture;
#[cfg(test)]
mod tests;
