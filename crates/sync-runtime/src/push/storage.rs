//! Push storage on the host's entry tables. Rust reads and writes the
//! records directly.

use super::{
    acceptance::Write,
    ports::{AcceptanceStore, Snapshots},
};
use crate::{
    mutation::{Row, Update},
    push::workspace::*,
    store::{Op, PushWrite, Query, Reconcile},
};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Map, Value};

#[allow(async_fn_in_trait)]
pub trait Backend {
    type Error;
    type Bytes;
    async fn commit_push(
        &self,
        batch: Vec<PushWrite>,
        blobs: &[Option<MergeBase<Self::Bytes>>],
    ) -> Result<bool, Self::Error>;
    fn invalid(message: &str) -> Self::Error;
    async fn query<T: DeserializeOwned>(&self, q: Query) -> Result<T, Self::Error>;
    async fn run(&self, op: Op) -> Result<bool, Self::Error>;
    async fn reconcile(&self, update: Value) -> Result<(), Self::Error> {
        let update: Reconcile = from(update).map_err(Self::invalid)?;
        self.run(Op::Reconcile(vec![update])).await.map(drop)
    }
}
fn from<T: DeserializeOwned>(value: Value) -> Result<T, &'static str> {
    serde_json::from_value(value).map_err(|_| "Invalid push entry data")
}
/// Copies `row` and overwrites the fields `fields` sets.
fn patch(row: &Value, fields: impl Serialize) -> Result<Value, &'static str> {
    let (Value::Object(row), Ok(Value::Object(fields))) = (row, serde_json::to_value(fields))
    else {
        return Err("Invalid push entry data");
    };
    let mut merged: Map<String, Value> = row.clone();
    merged.extend(fields);
    Ok(Value::Object(merged))
}

impl<B: Backend> Storage for B {
    type Error = B::Error;
    // The stored mutation, so a patch keeps every field the store holds.
    type Original = Value;
    async fn dirty(&self, id: &str) -> Result<Option<(Version, Value)>, B::Error> {
        let Some(row) = self.query::<Option<Value>>(Query::Dirty(id.into())).await? else {
            return Ok(None);
        };
        Ok(Some((from(row.clone()).map_err(B::invalid)?, row)))
    }
    async fn status(&self, row: Value, status: Status) -> Result<(), B::Error> {
        let mutation = from(patch(&row, status).map_err(B::invalid)?).map_err(B::invalid)?;
        self.run(Op::MarkDirty {
            mutation,
            require_base_blob: false,
        })
        .await
        .map(drop)
    }
}

impl<B: Backend> Entries for B {
    async fn local_at(&self, path: &str) -> Result<Option<Row>, B::Error> {
        self.query(Query::LocalAt(path.into())).await
    }
    async fn locals(&self) -> Result<Vec<Row>, B::Error> {
        self.query(Query::Locals).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, B::Error> {
        self.query(Query::Local(id.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, B::Error> {
        self.query(Query::Remote(id.into())).await
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, B::Error> {
        self.query(Query::Entry(id.into())).await
    }
    async fn clear_dirty(&self, id: &str) -> Result<(), B::Error> {
        self.run(Op::ClearMutation(id.into())).await.map(drop)
    }
    async fn clear_local(&self, id: &str) -> Result<(), B::Error> {
        self.run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply(&self, update: Update) -> Result<(), B::Error> {
        self.reconcile(serde_json::to_value(update).map_err(|_| B::invalid("Invalid sync update"))?)
            .await
    }
    async fn replace(
        &self,
        id: &str,
        row: Value,
        identity: Replacement,
        local: Option<Row>,
    ) -> Result<(), B::Error> {
        let mut update = serde_json::json!({ "entryId": id, "dirty": patch(&row, identity).map_err(B::invalid)? });
        if let Some(local) = local {
            update["local"] =
                serde_json::to_value(local).map_err(|_| B::invalid("Invalid sync update"))?;
        }
        self.reconcile(update).await
    }
}

/// Preserve optional fields from the exact snapshot used by the conditional write.
fn batch(
    expected: &[Value],
    writes: Vec<Write>,
    has_blob: impl Fn(usize) -> bool,
) -> Result<Vec<PushWrite>, &'static str> {
    let mut batch = Vec::with_capacity(writes.len());
    for (i, write) in writes.into_iter().enumerate() {
        let original = expected.get(i).cloned().unwrap_or(Value::Null);
        let next = match write {
            Write::Keep => original.clone(),
            Write::Update(update) => {
                let mut next = serde_json::to_value(&update).map_err(|_| "Invalid push write")?;
                if update.local.is_none() && !original.is_null() {
                    next["local"] = original["local"].clone();
                }
                if update.dirty.is_some() {
                    // Keep optional store fields on the newer mutation.
                    next["dirty"] = patch(&original["dirty"], &next["dirty"])?;
                }
                next
            }
        };
        let blob = has_blob(i);
        batch.push(PushWrite {
            expected: original,
            next: from(next)?,
            blob,
        });
    }
    Ok(batch)
}

pub struct MergeBase<B> {
    pub blob_id: String,
    pub hash: String,
    pub entry_id: String,
    pub bytes: B,
    pub cached_at: f64,
}
pub(super) struct BatchStore<'a, S: Backend> {
    pub tables: &'a S,
    pub blobs: Vec<Option<MergeBase<S::Bytes>>>,
}
impl<S: Backend> AcceptanceStore for BatchStore<'_, S> {
    type Error = S::Error;
    type Evidence = Vec<Value>;
    async fn read(&self, ids: &[&str]) -> Result<Snapshots<Vec<Value>>, S::Error> {
        let ids = ids.iter().map(|id| (*id).to_owned()).collect();
        let expected: Vec<Value> = self.tables.query(Query::States(ids)).await?;
        let rows = serde_json::from_value(Value::Array(expected.clone()))
            .map_err(|e| S::invalid(&format!("Invalid push entry data: {e}")))?;
        Ok(Snapshots { expected, rows })
    }
    async fn commit(&self, expected: Vec<Value>, writes: Vec<Write>) -> Result<bool, S::Error> {
        let batch = batch(&expected, writes, |i| {
            self.blobs.get(i).is_some_and(Option::is_some)
        })
        .map_err(S::invalid)?;
        self.tables.commit_push(batch, &self.blobs).await
    }
}
