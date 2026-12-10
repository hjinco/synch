//! Apply one verified batch. The store retains the original snapshots and blob
//! bodies. Rust owns the next state, authentication contexts and retry order.
use super::ports::{
    AcceptanceStore, MAX_SAFE_REVISION, MetadataContext, MetadataCrypto, Snapshots,
};
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources},
};
use futures_util::future::join_all;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;

const MAX_ATTEMPTS: usize = 3;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Acknowledgement {
    pub entry_id: String,
    pub mutation_id: String,
    pub op: Operation,
    pub hash: Option<String>,
    pub path: String,
    pub accepted_revision: u64,
    pub accepted_at: u64,
    pub remote_blob_id: Option<String>,
    pub local_hash: Option<String>,
}

impl Acknowledgement {
    pub fn new(input: &super::prepare::Input, accepted_revision: u64, accepted_at: u64) -> Self {
        let request = &input.request;
        let mutation = &request.mutation;
        Self {
            entry_id: request.entry_id.clone(),
            mutation_id: request.mutation_id.clone(),
            op: mutation.op,
            hash: mutation.hash.clone(),
            path: input.path.clone(),
            accepted_revision,
            accepted_at,
            remote_blob_id: if mutation.op == Operation::Delete {
                None
            } else {
                mutation.blob_id.clone()
            },
            local_hash: mutation.hash.clone(),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub entry_id: String,
    pub remote: Option<Revision>,
    pub local: Option<Local>,
    pub dirty: Option<Pending>,
}

#[derive(Deserialize)]
pub struct Revision {
    pub revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Local {
    pub path: Option<String>,
    pub hash: Option<String>,
    pub local_mtime: Option<f64>,
    pub local_size: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pending {
    pub entry_id: String,
    pub mutation_id: String,
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub encrypted_metadata: String,
}

#[derive(Debug)]
pub enum ApplyError<E> {
    Dependency(E),
    Invalid(&'static str),
    SnapshotConflict,
}

#[derive(Debug)]
pub enum Write {
    Keep,
    Update(Box<Update>),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub entry_id: String,
    pub base: BaseRow,
    pub remote: RemoteRow,
    /// None preserves the exact local row, including an edit made during upload.
    pub local: Option<LocalRow>,
    /// None clears the pending mutation. Otherwise patch only its authenticated base.
    pub dirty: Option<Rebase>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BaseRow {
    pub entry_id: String,
    pub path: String,
    pub revision: u64,
    pub deleted: bool,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRow {
    #[serde(flatten)]
    pub base: BaseRow,
    pub updated_at: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRow {
    pub entry_id: String,
    pub path: String,
    pub deleted: bool,
    pub blob_id: Option<String>,
    pub hash: Option<String>,
    pub updated_at: u64,
    pub local_mtime: Option<f64>,
    pub local_size: Option<u64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Rebase {
    pub base_revision: u64,
    pub base_blob_id: Option<String>,
    pub base_hash: Option<String>,
    pub encrypted_metadata: String,
}

pub async fn apply_accepted<S, C>(
    state: &Coordinator,
    owners: &impl coordinator::Store<Error = S::Error>,
    store: &S,
    crypto: &C,
    accepted: &[Acknowledgement],
) -> Result<(), ApplyError<S::Error>>
where
    S: AcceptanceStore,
    C: MetadataCrypto<Error = S::Error>,
{
    if accepted.is_empty() {
        return Ok(());
    }
    let mut seen = HashSet::new();
    let mut ids = Vec::with_capacity(accepted.len());
    for item in accepted {
        if item.accepted_revision > MAX_SAFE_REVISION || !seen.insert(&item.entry_id) {
            return Err(ApplyError::Invalid("Invalid accepted push batch"));
        }
        ids.push(item.entry_id.as_str());
    }
    let resources = Resources {
        entries: accepted.iter().map(|a| a.entry_id.clone()).collect(),
        paths: accepted.iter().map(|a| a.path.clone()).collect(),
    };
    let _guard = state
        .request(resources, None)
        .resolve(owners)
        .await
        .map_err(ApplyError::Dependency)?;
    for _ in 0..MAX_ATTEMPTS {
        let Snapshots { expected, rows } =
            store.read(&ids).await.map_err(ApplyError::Dependency)?;
        if rows.len() != ids.len()
            || rows.iter().zip(&ids).any(|(row, id)| {
                row.as_ref().is_some_and(|s| {
                    s.entry_id != *id || s.dirty.as_ref().is_some_and(|m| m.entry_id != *id)
                })
            })
        {
            return Err(ApplyError::Invalid(
                "Push snapshots do not match requested entries",
            ));
        }
        // Join every rebind even on failure. The caller may dispose its crypto
        // context as soon as this operation returns.
        let writes = join_all(
            accepted
                .iter()
                .zip(rows)
                .map(|(item, row)| prepare_write(crypto, item, row)),
        )
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()?;
        if store
            .commit(expected, writes)
            .await
            .map_err(ApplyError::Dependency)?
        {
            return Ok(());
        }
    }
    Err(ApplyError::SnapshotConflict)
}

async fn prepare_write<C: MetadataCrypto>(
    crypto: &C,
    item: &Acknowledgement,
    snapshot: Option<Snapshot>,
) -> Result<Write, ApplyError<C::Error>> {
    if snapshot
        .as_ref()
        .and_then(|s| s.remote.as_ref())
        .is_some_and(|r| r.revision > item.accepted_revision)
    {
        return Ok(Write::Keep);
    }
    let deleted = item.op == Operation::Delete;
    let base = BaseRow {
        entry_id: item.entry_id.clone(),
        path: item.path.clone(),
        revision: item.accepted_revision,
        deleted,
        blob_id: if deleted {
            None
        } else {
            item.remote_blob_id.clone()
        },
        hash: if deleted {
            None
        } else {
            item.local_hash.clone()
        },
    };
    let previous = snapshot.as_ref().and_then(|s| s.local.as_ref());
    let refresh = !deleted
        && previous
            .is_none_or(|local| local.path.as_ref() == Some(&item.path) && local.hash == item.hash);
    let local = refresh.then(|| LocalRow {
        entry_id: base.entry_id.clone(),
        path: base.path.clone(),
        deleted: false,
        blob_id: base.blob_id.clone(),
        hash: base.hash.clone(),
        updated_at: item.accepted_at,
        local_mtime: previous.and_then(|l| l.local_mtime),
        local_size: previous.and_then(|l| l.local_size),
    });
    let dirty = match snapshot.and_then(|s| s.dirty) {
        Some(pending) if pending.mutation_id != item.mutation_id => {
            let context = |revision| {
                MetadataContext::for_base(
                    &pending.entry_id,
                    pending.op,
                    pending.blob_id.as_deref(),
                    revision,
                )
                .map_err(ApplyError::Invalid)
            };
            let from = context(pending.base_revision)?;
            let to = context(base.revision)?;
            let encrypted_metadata = crypto
                .rebind(&pending.encrypted_metadata, &from, &to)
                .await
                .map_err(ApplyError::Dependency)?;
            Some(Rebase {
                base_revision: base.revision,
                base_blob_id: base.blob_id.clone(),
                base_hash: base.hash.clone(),
                encrypted_metadata,
            })
        }
        _ => None,
    };
    Ok(Write::Update(Box::new(Update {
        entry_id: item.entry_id.clone(),
        remote: RemoteRow {
            base: base.clone(),
            updated_at: item.accepted_at,
        },
        base,
        local,
        dirty,
    })))
}

#[cfg(test)]
mod tests;
