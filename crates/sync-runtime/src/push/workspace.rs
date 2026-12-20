//! Store mutations share the coordinator with pull and local events. Never
//! retain an entry lock while reserving upload memory or waiting on the server.
use super::{
    blocked::Reason,
    commit::{Key, ServerRejection},
    service::Deferral,
};
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources, Watch},
    local::Spellings,
    mutation::{Row, Update, Writer},
    store::Op,
};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    pub status: crate::store::Status,
    pub blocked_reason: Reason,
    pub blocked_encrypted_size_bytes: Option<u64>,
    pub blocked_max_file_size_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Replacement {
    pub mutation_id: String,
    pub blob_id: String,
    pub encrypted_metadata: String,
}

impl Status {
    pub(super) fn apply(self, row: &mut crate::store::Mutation) {
        row.status = Some(self.status);
        row.blocked_reason = Some(self.blocked_reason.as_str().into());
        row.blocked_encrypted_size_bytes = self.blocked_encrypted_size_bytes;
        row.blocked_max_file_size_bytes = self.blocked_max_file_size_bytes;
    }
}

impl Replacement {
    pub(super) fn apply(self, row: &mut crate::store::Mutation) {
        row.mutation_id = self.mutation_id;
        row.blob_id = Some(self.blob_id);
        row.encrypted_metadata = self.encrypted_metadata;
    }
}

pub(super) fn resources(id: &str, path: Option<&str>) -> Resources {
    Resources {
        entries: vec![id.into()],
        paths: path.into_iter().map(str::to_owned).collect(),
    }
}

#[allow(async_fn_in_trait)]
pub(super) trait Entries {
    type Error;
    async fn dirty(&self, id: &str) -> Result<Option<crate::store::Mutation>, Self::Error>;
    async fn status(
        &self,
        original: crate::store::Mutation,
        patch: Status,
    ) -> Result<(), Self::Error>;

    async fn current(&self, key: Key<'_>) -> Result<Option<crate::store::Mutation>, Self::Error> {
        Ok(self.dirty(key.entry_id).await?.filter(|m| {
            m.entry_id == key.entry_id
                && m.mutation_id == key.mutation_id
                && m.base_revision == key.base_revision
        }))
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, Self::Error>;
    async fn locals(&self) -> Result<Vec<Row>, Self::Error>;
    async fn local(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn remote(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn entry(&self, id: &str) -> Result<Option<Row>, Self::Error>;
    async fn clear_dirty(&self, mutation: &str) -> Result<(), Self::Error>;
    async fn clear_local(&self, id: &str) -> Result<(), Self::Error>;
    async fn apply(&self, update: Update) -> Result<(), Self::Error>;
    async fn replace(
        &self,
        id: &str,
        original: crate::store::Mutation,
        patch: Replacement,
        local: Option<Row>,
    ) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait Files {
    type Error;
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;
    async fn same(&self, a: &str, b: &str) -> Result<bool, Self::Error>;
    async fn lookup(&self, path: &str) -> Result<Option<String>, Self::Error>;
    fn supports_aliases(&self) -> bool {
        false
    }
    async fn copy(&self, path: &str) -> Result<String, Self::Error>;
    fn conflict(
        &self,
        id: &str,
        op: Operation,
        path: &str,
        copy: Option<&str>,
    ) -> Result<(), Self::Error>;
    fn rejected(&self, error: &ServerRejection) -> Self::Error;
}

#[allow(async_fn_in_trait)]
pub trait FilePolicy<E> {
    fn excludes_device(&self, path: &str) -> Result<bool, E>;
    async fn excludes_alias(&self, path: &str) -> Result<bool, E>;
    /// Recheck the operation after waiting for locks or host I/O, before a new write.
    fn check_push(&self) -> Result<(), E>;
}
pub(super) struct Workspace<'a, S: Entries, O, V, W, P, L> {
    pub policy: &'a P,
    pub writer: &'a W,
    pub state: &'a Coordinator,
    pub owners: &'a O,
    pub store: &'a S,
    pub files: &'a V,
    pub limits: L,
}

/// Only the authenticated path and mutation identity participate in local
/// checks. Staging and publication proofs belong to the selected protocol.
pub(super) trait CheckedFile {
    fn key(&self) -> Key<'_>;
    fn path(&self) -> &str;
}

pub(super) enum Open<T> {
    Deferred,
    Retry,
    Inspect(T),
}

pub(super) struct Dispatch {
    watch: Watch,
    resources: Resources,
}
impl Dispatch {
    /// Serialize the durable dispatch boundary with scans and watcher edits.
    /// Carry the verified delete paths through the write, then watch again
    /// before yielding to the host. Never hold the guard during transport.
    pub async fn prepare_v2<S: coordinator::Store>(
        &mut self,
        state: &Coordinator,
        owners: &S,
        store: &impl super::storage::Backend<Error = S::Error>,
        ready: Vec<(Key<'_>, &mut Option<Deferral>)>,
    ) -> Result<(), S::Error> {
        if ready.is_empty() {
            return Ok(());
        }
        let mutation = |key: Key<'_>| (key.entry_id.to_owned(), key.mutation_id.to_owned());
        self.resources.entries = ready
            .iter()
            .map(|(key, _)| key.entry_id.to_owned())
            .collect();
        let guard = self
            .watch
            .acquire(&self.resources)
            .await
            .ok_or_else(|| owners.stale())?;
        let op = Op::DispatchV2(ready.iter().map(|(key, _)| mutation(*key)).collect());
        if !store.run(op).await? {
            // The failed transaction wrote nothing. Only on contention, read the
            // batch under the same guard and retry the surviving mutations once.
            let ids: Vec<_> = ready.iter().map(|(key, _)| key.entry_id).collect();
            let states = store.states(&ids).await?;
            if states.len() != ready.len() {
                return Err(owners.stale());
            }
            let mut retry = Vec::new();
            self.resources.entries.clear();
            for ((key, check), state) in ready.into_iter().zip(states) {
                if state.as_ref().is_some_and(|row| row.has_v3()) {
                    return Err(owners.stale());
                }
                let pending = state.and_then(|row| row.dirty);
                if pending.is_some_and(|row| row.mutation_id == key.mutation_id) {
                    self.resources.entries.push(key.entry_id.to_owned());
                    retry.push(mutation(key));
                } else {
                    *check = Some(Deferral::Superseded);
                }
            }
            if !retry.is_empty() && !store.run(Op::DispatchV2(retry)).await? {
                return Err(owners.stale());
            }
        }
        drop(guard);
        self.watch = state.watch();
        Ok(())
    }

    // Check at the point of sending, after any asynchronous preparation. Release
    // the watch before starting the request so it never spans network I/O.
    pub async fn send<S: coordinator::Store, T>(
        self,
        owners: &S,
        send: impl AsyncFnOnce() -> Result<T, S::Error>,
    ) -> Result<T, S::Error> {
        if !self.current() {
            return Err(owners.stale());
        }
        drop(self);
        send().await
    }

    fn current(&self) -> bool {
        self.watch.can_dispatch(&self.resources)
    }
}

impl<
    S: Entries,
    O: coordinator::Store<Error = S::Error>,
    V: Files<Error = S::Error>,
    W: Writer<Error = S::Error>,
    P: FilePolicy<S::Error>,
    L,
> Workspace<'_, S, O, V, W, P, L>
{
    pub async fn open<I: CheckedFile + Clone>(
        &self,
        input: &I,
        check_hidden: bool,
    ) -> Result<Open<I>, S::Error> {
        let path = input.path();
        if self.policy.excludes_device(path)? || self.policy.excludes_alias(path).await? {
            return Ok(Open::Deferred);
        }
        if check_hidden {
            let key = input.key();
            let id = key.entry_id;
            let _guard = self
                .state
                .request(resources(id, Some(path)), None)
                .resolve(self.owners)
                .await?;
            if self.store.current(key).await?.is_none() {
                return Ok(Open::Retry);
            }
            let remote = self.store.remote(id).await?.and_then(|r| r.path);
            for candidate in std::iter::once(path).chain(remote.as_deref().filter(|p| *p != path)) {
                if !candidate.is_empty() && self.files.hidden(candidate).await? {
                    self.policy.check_push()?;
                    self.store.clear_dirty(key.mutation_id).await?;
                    self.store.clear_local(id).await?;
                    return Ok(Open::Deferred);
                }
            }
        }
        Ok(Open::Inspect(input.clone()))
    }

    async fn delete_owner(
        &self,
        path: &str,
        aliases: &mut Option<Spellings>,
    ) -> Result<Option<Row>, S::Error> {
        if let Some(owner) = self.store.local_at(path).await? {
            return Ok(Some(owner));
        }
        if !self.files.supports_aliases() {
            return Ok(None);
        }
        let index = if let Some(index) = aliases {
            index
        } else {
            let mut index = Spellings::default();
            for path in self
                .store
                .locals()
                .await?
                .into_iter()
                .filter(|row| !row.deleted)
                .filter_map(|row| row.path)
            {
                index.insert(path);
            }
            aliases.insert(index)
        };
        // Cache spellings only. Ownership may change during filesystem checks.
        match index
            .find(path, async |candidate| {
                self.files.same(path, candidate).await
            })
            .await?
        {
            Some(alias) => self.store.local_at(alias).await,
            None => Ok(None),
        }
    }

    pub async fn verify(
        &self,
        files: &[&impl CheckedFile],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), S::Error> {
        let watch = self.state.watch();
        let mut keys = Resources::default();
        let mut reasons = vec![None; files.len()];
        let mut aliases = None;
        // Check exclusions again after all disk lookups. Selection may change
        // while a later file in this batch is being inspected.
        for (file, reason) in files.iter().zip(&mut reasons) {
            if file.key().op != Operation::Delete {
                continue;
            }
            let found = self.files.lookup(file.path()).await?;
            let owner = match &found {
                Some(path) => self.delete_owner(path, &mut aliases).await?,
                None => None,
            };
            let current = self.store.current(file.key()).await?.is_some();
            let other = owner
                .as_ref()
                .is_some_and(|row| row.entry_id != file.key().entry_id);
            *reason = super::commit::verify_delete(current, found.is_some(), other);
            if reason.is_none() {
                keys.paths.extend(owner.and_then(|r| r.path));
            }
        }
        for (file, reason) in files.iter().zip(&mut reasons) {
            if reason.is_some() {
                continue;
            }
            if self.policy.excludes_alias(file.path()).await? {
                *reason = Some(Deferral::Excluded);
            } else if file.key().op == Operation::Delete {
                keys.entries.push(file.key().entry_id.to_owned());
                keys.paths.push(file.path().to_owned());
            }
        }
        let dispatch = Dispatch {
            watch,
            resources: keys,
        };
        if !dispatch.current() {
            return Err(self.owners.stale());
        }
        Ok((reasons, dispatch))
    }
}

#[cfg(test)]
mod tests;
