//! Push operations receive their dependencies separately.
//! Futures can borrow their adapter and run on a single-threaded Wasm executor.
use super::acceptance::Write;
use crate::Operation;
use serde::Serialize;
use sync_vault_store::StateRow;

pub(super) trait AcceptanceStore {
    type Error;

    fn read(
        &self,
        ids: &[&str],
    ) -> impl Future<Output = Result<Vec<Option<StateRow>>, Self::Error>>;

    /// Compare every snapshot and write all entries and their cached blobs atomically.
    /// Only a snapshot mismatch returns false.
    fn commit(
        &self,
        expected: Vec<Option<StateRow>>,
        writes: Vec<Write>,
    ) -> impl Future<Output = Result<bool, Self::Error>>;
}

pub(super) trait MetadataCrypto {
    type Error;

    fn rebind(
        &self,
        ciphertext: &str,
        from: &MetadataContext,
        to: &MetadataContext,
    ) -> impl Future<Output = Result<String, Self::Error>>;
}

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
        if revision >= crate::MAX_SAFE_INTEGER {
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

pub trait MetadataReader {
    type Error;
    fn path(
        &self,
        ciphertext: &str,
        context: &MetadataContext,
    ) -> impl Future<Output = Result<String, Self::Error>>;
}
