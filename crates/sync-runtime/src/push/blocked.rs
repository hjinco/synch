use super::ports::{BlockedStore, MetadataContext, MetadataReader};
use crate::{Operation, rules};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// The injected write checks the mutation version under the store's entry lock.
/// Only successful writes count towards the scheduler's next push.
pub async fn unblock<F, Fut, E>(sizes: &[Option<u64>], limit: u64, mut clear: F) -> Result<usize, E>
where
    F: FnMut(usize) -> Fut,
    Fut: Future<Output = Result<bool, E>>,
{
    let mut count = 0;
    for (index, size) in sizes.iter().enumerate() {
        if (limit == 0 || size.is_some_and(|bytes| bytes <= limit)) && clear(index).await? {
            count += 1;
        }
    }
    Ok(count)
}

#[derive(Clone, Copy, Deserialize, Serialize, Debug, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    FileTooLarge,
    IncompatiblePath,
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

#[derive(Debug)]
pub enum ListError<E> {
    Dependency(E),
    Invalid(&'static str),
}

pub async fn list<S, C>(store: &S, crypto: &C) -> Result<Vec<Warning>, ListError<S::Error>>
where
    S: BlockedStore,
    C: MetadataReader<Error = S::Error>,
{
    let mut warnings = Warnings::default();
    let (sizes, paths) = futures_util::future::join(
        store.blocked(Reason::FileTooLarge),
        store.blocked(Reason::IncompatiblePath),
    )
    .await;
    let sizes = sizes.map_err(ListError::Dependency)?;
    let paths = paths.map_err(ListError::Dependency)?;
    for row in sizes.into_iter().chain(paths) {
        let row = row.map_err(ListError::Dependency)?;
        if let Some(context) = row.context().map_err(ListError::Invalid)? {
            let path = crypto
                .path(&row.encrypted_metadata, &context)
                .await
                .map_err(ListError::Dependency)?;
            warnings.local(row, path);
        }
    }
    for page in store.remote_pages().await.map_err(ListError::Dependency)? {
        warnings.remote(page.map_err(ListError::Dependency)?);
    }
    Ok(warnings.finish())
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use serde_json::{from_value, json};

    #[test]
    fn exact_limit_unlimited_and_superseded_writes() {
        let sizes = [None, Some(1 << 33), Some(100), Some(99)];
        for (limit, expected, count) in [(100, vec![2, 3], 1), (0, vec![0, 1, 2, 3], 3)] {
            let mut seen = vec![];
            let result = unblock(&sizes, limit, |i| {
                seen.push(i);
                std::future::ready(Ok::<_, ()>(i != 3))
            })
            .now_or_never()
            .unwrap()
            .unwrap();
            assert_eq!(seen, expected);
            assert_eq!(result, count);
        }
    }

    #[test]
    fn remote_warnings_replace_by_path_without_reordering_or_reviving_deletes() {
        let mut warnings = Warnings::default();
        let local: Blocked = from_value(
            json!({"entryId":"a","op":"upsert","baseRevision":1,"encryptedMetadata":"opaque",
            "blockedEncryptedSizeBytes":123}),
        )
        .unwrap();
        assert_eq!(local.context().unwrap().unwrap().revision, 2);
        warnings.local(local, "a:b.md".into());
        warnings.remote(
            from_value(json!([
                {"path":"한글.md","deleted":false},{"path":"CON.txt","deleted":false},
                {"path":"a:b.md","deleted":false},{"path":"gone:bad","deleted":true}
            ]))
            .unwrap(),
        );
        let rows = warnings.finish();
        assert_eq!(
            rows.iter().map(|w| w.path.as_str()).collect::<Vec<_>>(),
            ["a:b.md", "CON.txt"]
        );
        assert_eq!(rows[0].reason, Reason::IncompatiblePath);
        assert_eq!(rows[0].encrypted_size_bytes, None);
    }
}
