use super::ports::{MetadataContext, MetadataReader};
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources},
    rules,
    store::{self, Invalid, Mutation, Op, Query, Tables},
};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    FileTooLarge,
    IncompatiblePath,
}

impl Reason {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::FileTooLarge => "file_too_large",
            Self::IncompatiblePath => "incompatible_path",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Blocked {
    pub entry_id: String,
    pub op: Operation,
    pub base_revision: u64,
    pub blob_id: Option<String>,
    pub encrypted_metadata: String,
    pub blocked_reason: Option<Reason>,
    pub blocked_encrypted_size_bytes: Option<u64>,
    pub blocked_max_file_size_bytes: Option<u64>,
}

impl Blocked {
    fn context(&self) -> Result<Option<MetadataContext>, &'static str> {
        if self.op == Operation::Delete {
            return Ok(None);
        }
        MetadataContext::for_base(
            &self.entry_id,
            self.op,
            self.blob_id.as_deref(),
            self.base_revision,
        )
        .map(Some)
    }
}

#[derive(Deserialize)]
pub struct Remote {
    pub path: Option<String>,
    pub deleted: bool,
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
    fn local(&mut self, row: Blocked, path: String) {
        self.insert(Warning {
            path,
            reason: row.blocked_reason.unwrap_or(Reason::FileTooLarge),
            encrypted_size_bytes: row.blocked_encrypted_size_bytes,
            max_file_size_bytes: row.blocked_max_file_size_bytes,
        });
    }
    fn remote(&mut self, rows: Vec<Remote>) {
        for row in rows {
            if let Some(path) = row.path
                && !row.deleted
                && !path.is_empty()
                && !rules::portable(&path)
            {
                self.insert(Warning {
                    path,
                    reason: Reason::IncompatiblePath,
                    encrypted_size_bytes: None,
                    max_file_size_bytes: None,
                });
            }
        }
    }
    fn finish(self) -> Vec<Warning> {
        self.rows
    }
}

/// Zero means unlimited. An unknown encrypted size cannot clear an existing
/// block under a finite limit.
pub(super) fn fits(limit: u64, encrypted_bytes: Option<u64>) -> bool {
    limit == 0 || encrypted_bytes.is_some_and(|size| size <= limit)
}

const FILE_TOO_LARGE: &str = "file_too_large";

pub async fn list<S: Tables, C: MetadataReader>(
    store: &S,
    crypto: &C,
) -> Result<Vec<Warning>, S::Error>
where
    S::Error: From<C::Error>,
{
    let mut warnings = Warnings::default();
    let (sizes, paths) = futures_util::future::join(
        store::query::<_, Vec<Blocked>>(store, Query::Blocked(FILE_TOO_LARGE.into())),
        store::query::<_, Vec<Blocked>>(store, Query::Blocked("incompatible_path".into())),
    )
    .await;
    for row in sizes?.into_iter().chain(paths?) {
        if let Some(context) = row.context().map_err(|message| Invalid(message.into()))? {
            let path = crypto.path(&row.encrypted_metadata, &context).await?;
            warnings.local(row, path);
        }
    }
    warnings.remote(store::query(store, Query::Remotes).await?);
    Ok(warnings.finish())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Candidate {
    entry_id: String,
    mutation_id: String,
    base_revision: u64,
    blocked_encrypted_size_bytes: Option<u64>,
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
    limit: u64,
    changes: &Changes,
) -> Result<(), E>
where
    S::Error: Into<E>,
    O::Error: Into<E>,
{
    let rows: Vec<Candidate> = store::query(store, Query::Blocked(FILE_TOO_LARGE.into()))
        .await
        .map_err(Into::into)?;

    for expected in rows {
        if !fits(limit, expected.blocked_encrypted_size_bytes) {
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
        let Some(mut current) =
            store::query::<_, Option<Mutation>>(store, Query::Dirty(id.clone()))
                .await
                .map_err(Into::into)?
        else {
            continue;
        };
        if current.entry_id != id
            || current.mutation_id != expected.mutation_id
            || current.base_revision != expected.base_revision
            || current.status != Some(store::Status::Blocked)
            || current.blocked_reason.as_deref() != Some(FILE_TOO_LARGE)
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
