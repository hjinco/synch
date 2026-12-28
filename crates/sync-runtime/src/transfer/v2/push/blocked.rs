use super::ports::{MetadataContext, MetadataReader};
use serde::Serialize;
use std::collections::HashSet;
use sync_content::Operation;
use sync_rules as rules;
pub(super) use sync_vault_store::BlockedReason as Reason;
use sync_vault_store::{self as store, Invalid, Mutation, Tables, read};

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
}

pub async fn list<S: Tables, C: MetadataReader>(
    store: &S,
    crypto: &C,
) -> Result<Vec<Warning>, S::Error>
where
    S::Error: From<C::Error>,
{
    let mut warnings = Vec::new();
    let mut seen = HashSet::new();
    for row in store::query(store, read::all_blocked()).await? {
        let row = Mutation::from(row);
        let reason = Reason::from_stored(row.blocked_reason.as_deref()).map_err(Invalid)?;
        if let Some(context) = context(&row).map_err(|message| Invalid(message.into()))? {
            let path = crypto.path(&row.encrypted_metadata, &context).await?;
            if seen.insert(path.clone()) {
                warnings.push(Warning { path, reason });
            }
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
        if seen.insert(path.clone()) {
            warnings.push(Warning {
                path,
                reason: Reason::IncompatiblePath,
            });
        }
    }
    Ok(warnings)
}

/// Record durable writes even when another worker fails or a quota response
/// shortens the commit batch. Notify once, after releasing all entry locks.
#[derive(Default)]
pub struct Changes {
    changed: std::cell::Cell<bool>,
}
impl Changes {
    pub(crate) fn record(&self) {
        self.changed.set(true);
    }
    pub fn changed(&self) -> bool {
        self.changed.get()
    }
    pub(crate) fn finish<T, E>(
        &self,
        result: Result<T, E>,
        notify: impl FnOnce() -> Result<(), E>,
    ) -> Result<T, E> {
        if !self.changed() {
            return result;
        }
        // Always notify, but preserve the operation error for retry classification.
        let notification = notify();
        let value = result?;
        notification?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests;
