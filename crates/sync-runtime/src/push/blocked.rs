use super::ports::{MetadataContext, MetadataReader};
pub use crate::mutation::BlockedReason as Reason;
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources},
    rules,
    store::{self, Invalid, Mutation, Op, Tables, read},
};
use serde::Serialize;
use std::collections::HashMap;
use sync_content::{blob::StoredBytes, upload::V2FileLimit};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum UploadBlock {
    FileTooLarge { stored_bytes: StoredBytes },
    IncompatiblePath,
}

impl UploadBlock {
    pub(super) fn reason(self) -> Reason {
        match self {
            Self::FileTooLarge { .. } => Reason::FileTooLarge,
            Self::IncompatiblePath => Reason::IncompatiblePath,
        }
    }

    pub(super) fn stored_bytes(self) -> Option<u64> {
        match self {
            Self::FileTooLarge { stored_bytes } => Some(stored_bytes.0),
            Self::IncompatiblePath => None,
        }
    }
}

fn context(row: &Mutation) -> Result<Option<MetadataContext>, &'static str> {
    if row.v3.is_some() || row.base_v3.is_some() || row.op == Operation::Delete {
        return Ok(None);
    }
    MetadataContext::for_base(
        &row.entry_id,
        row.op,
        row.blob_id.as_deref(),
        row.base_revision,
    )
    .map(Some)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Warning {
    pub path: String,
    pub reason: Reason,
    pub encrypted_size_bytes: Option<u64>,
    pub max_file_size_bytes: Option<u64>,
}

/// Preserve first appearance order while allowing remote incompatibility to
/// replace an earlier size warning for the same path.
#[derive(Default)]
struct Warnings {
    positions: HashMap<String, usize>,
    rows: Vec<Warning>,
}

impl Warnings {
    fn insert(&mut self, warning: Warning) {
        if let Some(&index) = self.positions.get(&warning.path) {
            self.rows[index] = warning;
        } else {
            self.positions.insert(warning.path.clone(), self.rows.len());
            self.rows.push(warning);
        }
    }
    fn local(&mut self, row: Mutation, path: String, reason: Reason) {
        self.insert(Warning {
            path,
            reason,
            encrypted_size_bytes: row.blocked_encrypted_size_bytes,
            max_file_size_bytes: row.blocked_max_file_size_bytes,
        });
    }
    fn finish(self) -> Vec<Warning> {
        self.rows
    }
}

pub async fn list<S: Tables, C: MetadataReader>(
    store: &S,
    crypto: &C,
) -> Result<Vec<Warning>, S::Error>
where
    S::Error: From<C::Error>,
{
    let mut warnings = Warnings::default();
    for row in store::query(store, read::all_blocked()).await? {
        let row = Mutation::from(row);
        let reason = Reason::from_stored(row.blocked_reason.as_deref()).map_err(Invalid)?;
        if let Some(context) = context(&row).map_err(|message| Invalid(message.into()))? {
            let path = crypto.path(&row.encrypted_metadata, &context).await?;
            warnings.local(row, path, reason);
        }
    }
    let mut paths = store
        .scan(store::ScanFields::RemotePaths, |row| {
            let path = row.remote_path.as_ref()?;
            (row.remote_known && !row.remote_deleted && !path.is_empty() && !rules::portable(path))
                .then(|| (row.remote_updated_at, row.entry_id.clone(), path.clone()))
        })
        .await?;
    store::sort_by_update(&mut paths, |(at, id, _)| (*at, id));
    for (_, _, path) in paths {
        warnings.insert(Warning {
            path,
            reason: Reason::IncompatiblePath,
            encrypted_size_bytes: None,
            max_file_size_bytes: None,
        });
    }
    Ok(warnings.finish())
}

/// Record durable writes even when another worker fails or a quota response
/// shortens the commit batch. Notify once, after releasing all entry locks.
#[derive(Default)]
pub struct Changes(std::cell::Cell<bool>);
impl Changes {
    pub(crate) fn record(&self) {
        self.0.set(true);
    }
    pub fn changed(&self) -> bool {
        self.0.get()
    }
    pub(crate) fn finish<T, E>(
        &self,
        result: Result<T, E>,
        notify: impl FnOnce() -> Result<(), E>,
    ) -> Result<T, E> {
        if !self.0.get() {
            return result;
        }
        // Always notify, but preserve the operation error for retry classification.
        let notification = notify();
        let value = result?;
        notification?;
        Ok(value)
    }
}

/// A policy update can wait behind a local edit. Recheck the mutation under
/// the same entry lock used by push before making it eligible for upload.
pub async fn unblock<S: Tables, O: coordinator::Store, E>(
    state: &Coordinator,
    owners: &O,
    store: &S,
    max_file_size_bytes: u64,
    changes: &Changes,
) -> Result<(), E>
where
    S::Error: Into<E>,
    O::Error: Into<E>,
{
    let file_limit = V2FileLimit::from_policy(max_file_size_bytes);
    let rows = store::query(store, read::blocked(Reason::FileTooLarge))
        .await
        .map_err(Into::into)?;

    for expected in rows.into_iter().map(Mutation::from) {
        if expected.v3.is_some()
            || expected.base_v3.is_some()
            || !file_limit.allows_retry(expected.blocked_encrypted_size_bytes.map(StoredBytes))
        {
            continue;
        }
        let id = expected.entry_id;
        let _guard = state
            .request(
                Resources {
                    entries: vec![id.clone()],
                    paths: vec![],
                },
                None,
            )
            .resolve(owners)
            .await
            .map_err(Into::into)?;
        let record = store::by_id(store, id.clone()).await.map_err(Into::into)?;
        let Some(current) = record.filter(|r| !r.has_v3()).and_then(|r| r.pending()) else {
            continue;
        };
        let mut current = Mutation::from(current);
        if current.entry_id != id
            || current.mutation_id != expected.mutation_id
            || current.base_revision != expected.base_revision
            || current.status != Some(store::Status::Blocked)
            || current.blocked_reason.as_deref() != Some(Reason::FileTooLarge.as_str())
            || current.blocked_encrypted_size_bytes != expected.blocked_encrypted_size_bytes
        {
            continue;
        }
        current.status = Some(store::Status::Pending);
        current.blocked_reason = None;
        current.blocked_encrypted_size_bytes = None;
        current.blocked_max_file_size_bytes = None;
        store::run(
            store,
            Op::MarkDirty {
                mutation: current,
                require_base_blob: false,
            },
        )
        .await
        .map_err(Into::into)?;
        changes.record();
    }
    Ok(())
}

#[cfg(test)]
mod tests;
