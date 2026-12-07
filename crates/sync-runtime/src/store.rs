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
pub use rows::{BaseRow, EntryRow, PendingRow, ReconcileState, RemoteRow, StateRow};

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

/// The store primitives. `decide` runs synchronously between the reads and
/// the writes because IndexedDB commits a transaction at the next await that
/// is not one of its own requests.
#[allow(async_fn_in_trait)]
pub trait Tables {
    type Error: From<Invalid>;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, Self::Error>;
    /// Returns whether `decide` chose to write.
    async fn transact(
        &self,
        reads: &Reads,
        decide: impl FnOnce(Vec<Vec<Record>>, Vec<Option<String>>) -> Result<Option<Writes>, Invalid>,
    ) -> Result<bool, Self::Error>;
}

pub async fn run<S: Tables>(store: &S, op: Op) -> Result<bool, S::Error> {
    let plan = Plan::new(op);
    store
        .transact(&plan.reads(), |entries, blobs| plan.decide(entries, blobs))
        .await
}

pub async fn query<S: Tables>(store: &S, query: Query) -> Result<serde_json::Value, S::Error> {
    let rows = store.read(&query.lookups()).await?;
    Ok(query.answer(rows)?)
}

#[cfg(test)]
mod tests;
