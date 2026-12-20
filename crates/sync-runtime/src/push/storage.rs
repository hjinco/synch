//! Push reads typed entry projections. The store retains the original state
//! for a conditional write while acceptance only sees the fields it needs.
use super::{acceptance::Write, ports::AcceptanceStore, workspace::*};
use sync_vault_store::{
    self as store, Lookup, Mutation, Op, PushWrite, Row, StateInput, StateRow, Tables, Update,
};

#[allow(async_fn_in_trait)]
pub trait Backend: store::RemoteWrites {
    fn invalid(message: &str) -> Self::Error;
    fn entries(&self) -> &impl Tables<Error: Into<Self::Error>>;

    async fn pending_mutation(&self, id: &str) -> Result<Option<Mutation>, Self::Error> {
        let record = store::by_id(self.entries(), id).await.map_err(Into::into)?;
        if record.as_ref().is_some_and(store::Record::has_v3) {
            return Err(Self::invalid("Cannot dispatch v3 state via legacy sync"));
        }
        Ok(record.and_then(|r| r.pending()).map(Into::into))
    }

    async fn pending_page(
        &self,
        limit: u32,
        exclude: Vec<String>,
    ) -> Result<Vec<Mutation>, Self::Error> {
        let lookup = Lookup::Pending {
            limit: Some(limit),
            exclude,
        };
        let rows = store::read_checked(self.entries(), &[lookup])
            .await
            .map_err(Into::into)?;
        if rows.iter().flatten().any(store::Record::has_v3) {
            return Err(Self::invalid("Cannot dispatch v3 state via legacy sync"));
        }
        Ok(rows
            .into_iter()
            .flatten()
            .filter_map(|r| r.pending().map(Into::into))
            .collect())
    }

    async fn states(&self, ids: &[&str]) -> Result<Vec<Option<StateRow>>, Self::Error> {
        store::states(self.entries(), ids).await.map_err(Into::into)
    }

    async fn run(&self, op: Op) -> Result<bool, Self::Error> {
        store::run(self.entries(), op).await.map_err(Into::into)
    }
}

impl<B: Backend> Entries for B {
    type Error = B::Error;
    async fn dirty(&self, id: &str) -> Result<Option<Mutation>, B::Error> {
        self.pending_mutation(id).await
    }
    async fn status(&self, mut mutation: Mutation, status: Status) -> Result<(), B::Error> {
        status.apply(&mut mutation);
        self.run(Op::MarkDirty {
            mutation,
            require_base_blob: false,
        })
        .await
        .map(drop)
    }

    async fn local_at(&self, path: &str) -> Result<Option<Row>, B::Error> {
        store::local_at(self.entries(), path)
            .await
            .map_err(Into::into)
    }
    async fn locals(&self) -> Result<Vec<Row>, B::Error> {
        store::local_rows(self.entries()).await.map_err(Into::into)
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, B::Error> {
        Ok(store::by_id(self.entries(), id)
            .await
            .map_err(Into::into)?
            .and_then(|r| r.local()))
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, B::Error> {
        Ok(store::by_id(self.entries(), id)
            .await
            .map_err(Into::into)?
            .and_then(|r| r.remote())
            .map(Into::into))
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, B::Error> {
        Ok(store::by_id(self.entries(), id)
            .await
            .map_err(Into::into)?
            .and_then(|r| r.entry())
            .map(Into::into))
    }
    async fn clear_dirty(&self, id: &str) -> Result<(), B::Error> {
        self.run(Op::ClearMutation(id.into())).await.map(drop)
    }
    async fn clear_local(&self, id: &str) -> Result<(), B::Error> {
        self.run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply(&self, update: Update) -> Result<(), B::Error> {
        self.run(crate::mutation::reconcile([update]))
            .await
            .map(drop)
    }
    async fn replace(
        &self,
        id: &str,
        mut original: Mutation,
        identity: Replacement,
        local: Option<Row>,
    ) -> Result<(), B::Error> {
        identity.apply(&mut original);
        self.run(Op::replace_pending(id, local, original))
            .await
            .map(drop)
    }
}

fn next_state(original: Option<&StateRow>, write: Write) -> Result<StateInput, &'static str> {
    match write {
        Write::Keep => original
            .cloned()
            .map(Into::into)
            .ok_or("Missing accepted push snapshot"),
        Write::Update(update) => {
            let dirty = match update.dirty {
                None => None,
                Some(rebase) => {
                    let mut row: Mutation = original
                        .and_then(|s| s.dirty.clone())
                        .ok_or("Missing mutation for push rebase")?
                        .into();
                    row.base_revision = rebase.base_revision;
                    row.base_blob_id = rebase.base_blob_id;
                    row.base_hash = rebase.base_hash;
                    row.encrypted_metadata = rebase.encrypted_metadata;
                    Some(row)
                }
            };
            Ok(StateInput {
                entry_id: update.entry_id,
                base: update.base,
                remote: Some(update.remote),
                local: update
                    .local
                    .or_else(|| original.and_then(|s| s.local.clone())),
                dirty,
            })
        }
    }
}

pub(super) struct BatchStore<'a, S: Backend> {
    pub check_store: &'a dyn Fn() -> Result<(), S::Error>,
    pub tables: &'a S,
    pub blobs: sync_vault_store::RemoteBlobs<S::Bytes>,
}
impl<S: Backend> AcceptanceStore for BatchStore<'_, S> {
    type Error = S::Error;
    async fn read(&self, ids: &[&str]) -> Result<Vec<Option<StateRow>>, S::Error> {
        let states = self.tables.states(ids).await?;
        // Match the old host projection: sizes are JS-safe unsigned integers.
        for size in states
            .iter()
            .flatten()
            .filter_map(|state| state.local.as_ref()?.local_size)
        {
            if !sync_platform::is_safe_size(size) {
                return Err(S::invalid("Invalid push entry data: invalid localSize"));
            }
        }
        Ok(states)
    }
    async fn commit(
        &self,
        expected: Vec<Option<StateRow>>,
        writes: Vec<Write>,
    ) -> Result<bool, S::Error> {
        if writes.len() != expected.len() {
            return Err(S::invalid("Push writes do not match the read snapshots"));
        }
        let mut batch = Vec::with_capacity(writes.len());
        for (i, (original, write)) in expected.into_iter().zip(writes).enumerate() {
            let next = next_state(original.as_ref(), write).map_err(S::invalid)?;
            batch.push(PushWrite::observed(
                original,
                next,
                self.blobs.get(i).is_some_and(Option::is_some),
            ));
        }
        (self.check_store)()?;
        self.tables
            .commit_remote(Op::CommitPush(batch), self.blobs.clone())
            .await
    }
}
