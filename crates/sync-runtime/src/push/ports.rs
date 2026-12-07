//! Push operations receive their dependencies separately.
//! Futures can borrow their adapter and run on a single-threaded Wasm executor.
use super::acceptance::{Snapshot, Write};
use super::blocked::{Blocked, Reason, Remote};
use crate::Operation;
use serde::Serialize;

pub struct Snapshots<E> {
    pub expected: E,
    pub rows: Vec<Option<Snapshot>>,
}

pub trait AcceptanceStore {
    type Error;
    /// Exact rows or version tokens retained by the store for one conditional write.
    type Evidence;

    fn read(
        &self,
        ids: &[&str],
    ) -> impl Future<Output = Result<Snapshots<Self::Evidence>, Self::Error>>;

    /// Compare every snapshot and write all entries and their cached blobs atomically.
    /// Only a snapshot mismatch returns false.
    fn commit(
        &self,
        expected: Self::Evidence,
        writes: Vec<Write>,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
}

pub trait MetadataCrypto {
    type Error;

    fn rebind(
        &self,
        ciphertext: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> impl Future<Output = Result<String, Self::Error>>;
}

pub(super) const MAX_SAFE_REVISION: u64 = (1 << 53) - 1;
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MetadataContext {
    pub entry_id: String,
    pub revision: u64,
    pub op: Operation,
    pub blob_id: Option<String>,
}

impl MetadataContext {
    pub fn context(&self) -> crate::mutation::Context<'_> {
        crate::mutation::Context {
            entry_id: &self.entry_id,
            revision: self.revision,
            op: self.op,
            blob_id: self.blob_id.as_deref(),
        }
    }

    pub fn for_base(
        entry_id: &str,
        op: Operation,
        blob_id: Option<&str>,
        revision: u64,
    ) -> Result<Self, &'static str> {
        if revision >= MAX_SAFE_REVISION {
            return Err("Unsafe push metadata revision");
        }
        Ok(Self {
            entry_id: entry_id.to_owned(),
            op,
            blob_id: blob_id.map(str::to_owned),
            revision: revision + 1,
        })
    }
}

pub trait BlockedStore {
    type Error;
    // Decode one encrypted row at a time, including on large vaults.
    type Rows: IntoIterator<Item = Result<Blocked, Self::Error>>;
    fn blocked(&self, reason: Reason) -> impl Future<Output = Result<Self::Rows, Self::Error>>;
    /// Decode remote rows in bounded batches, even for a large vault.
    type Pages: IntoIterator<Item = Result<Vec<Remote>, Self::Error>>;
    fn remote_pages(&self) -> impl Future<Output = Result<Self::Pages, Self::Error>>;
}

pub trait MetadataReader {
    type Error;
    fn path(
        &self,
        ciphertext: &str,
        context: &MetadataContext,
    ) -> impl Future<Output = Result<String, Self::Error>>;
}
