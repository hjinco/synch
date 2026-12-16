//! Store mutations share the coordinator with pull and local events. Never
//! retain an entry lock while reserving upload memory or waiting on the server.
use super::{
    blocked::{Reason, UploadBlock},
    commit::{Action, ServerRejection},
    service::Deferral,
    v2::{Open, Request, Staged, prepare::Input},
};
use crate::blob::{StoredBytes, WholeV2Sizes};
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources, Watch},
    local::{Spellings, Stat},
    mutation::{self, ContentPlan, Row, Update, Writer},
};
use serde::Serialize;
use sync_content::upload::V2FileLimit;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    status: crate::store::Status,
    blocked_reason: Reason,
    blocked_encrypted_size_bytes: Option<u64>,
    blocked_max_file_size_bytes: Option<u64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Replacement {
    mutation_id: String,
    blob_id: String,
    encrypted_metadata: String,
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

fn resources(id: &str, path: Option<&str>) -> Resources {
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

    async fn current(
        &self,
        request: &Request,
    ) -> Result<Option<crate::store::Mutation>, Self::Error> {
        Ok(self.dirty(&request.entry_id).await?.filter(|m| {
            m.entry_id == request.entry_id
                && m.mutation_id == request.mutation_id
                && m.base_revision == request.mutation.base_revision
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
pub(super) struct Workspace<'a, S: Entries, O, V, W, P> {
    pub policy: &'a P,
    pub writer: &'a W,
    pub state: &'a Coordinator,
    pub owners: &'a O,
    pub store: &'a S,
    pub files: &'a V,
    pub file_limit: V2FileLimit,
}

#[derive(Debug, PartialEq)]
pub enum UploadResult<T = ()> {
    Ready(T),
    Quota,
    TooLarge { stored_bytes: StoredBytes },
    Changed { hash: String, sizes: WholeV2Sizes },
}

impl<T> UploadResult<T> {
    pub(super) fn map_ready<U>(self, f: impl FnOnce(T) -> U) -> UploadResult<U> {
        match self {
            Self::Ready(value) => UploadResult::Ready(f(value)),
            Self::Quota => UploadResult::Quota,
            Self::TooLarge { stored_bytes } => UploadResult::TooLarge { stored_bytes },
            Self::Changed { hash, sizes } => UploadResult::Changed { hash, sizes },
        }
    }
}

pub(super) struct Dispatch {
    watch: Watch,
    resources: Resources,
}
impl Dispatch {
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
> Workspace<'_, S, O, V, W, P>
{
    pub async fn open(&self, input: &Input, check_hidden: bool) -> Result<Open, S::Error> {
        let path = &input.path;
        if self.policy.excludes_device(path)? || self.policy.excludes_alias(path).await? {
            return Ok(Open::Deferred);
        }
        if check_hidden {
            let request = &input.request;
            let id = &request.entry_id;
            let _guard = self
                .state
                .request(resources(id, Some(path)), None)
                .resolve(self.owners)
                .await?;
            if self.store.current(request).await?.is_none() {
                return Ok(Open::Retry);
            }
            let remote = self.store.remote(id).await?.and_then(|r| r.path);
            for candidate in
                std::iter::once(path.as_str()).chain(remote.as_deref().filter(|p| *p != path))
            {
                if !candidate.is_empty() && self.files.hidden(candidate).await? {
                    self.policy.check_push()?;
                    self.store.clear_dirty(&request.mutation_id).await?;
                    self.store.clear_local(id).await?;
                    return Ok(Open::Deferred);
                }
            }
        }
        Ok(Open::Inspect(input.clone()))
    }

    pub async fn oversized(
        &self,
        input: &Input,
        stat: Stat,
        bytes: StoredBytes,
    ) -> Result<Option<StoredBytes>, S::Error> {
        if self.file_limit.exceeded_by(bytes).is_none() {
            return Ok(None);
        }
        let local = self.store.local(&input.request.entry_id).await?;
        let cached = local
            .as_ref()
            .and_then(|row| row.cached_hash(&input.path, stat));
        Ok((cached.is_some() && cached == input.request.mutation.hash.as_deref()).then_some(bytes))
    }

    pub async fn block(&self, request: &Request, block: UploadBlock) -> Result<bool, S::Error> {
        let _guard = self
            .state
            .request(resources(&request.entry_id, None), None)
            .resolve(self.owners)
            .await?;
        if let Some(row) = self.store.current(request).await? {
            self.policy.check_push()?;
            let bytes = block.stored_bytes();
            self.store
                .status(
                    row,
                    Status {
                        status: crate::store::Status::Blocked,
                        blocked_reason: block.reason(),
                        blocked_encrypted_size_bytes: bytes,
                        blocked_max_file_size_bytes: bytes.and(self.file_limit.maximum()),
                    },
                )
                .await?;
            return Ok(true);
        }
        Ok(false)
    }

    // Start the watch before reading the source. Prepared and ready files
    // retain their reservations through dispatch and local application.
    pub async fn stage<T>(
        &self,
        input: &Input,
        upload: impl Future<Output = Result<UploadResult<T>, S::Error>>,
        success: impl FnOnce(T) -> Staged,
        release: impl FnOnce(),
    ) -> Result<Staged, S::Error> {
        let watch = self.state.watch();
        let result = match upload.await {
            Ok(UploadResult::Ready(value)) => return Ok(success(value)),
            Ok(UploadResult::Quota) => Ok(Staged::Quota),
            Ok(UploadResult::TooLarge { stored_bytes }) => Ok(Staged::TooLarge { stored_bytes }),
            Ok(UploadResult::Changed { hash, sizes }) => {
                self.changed(&watch, input, hash, sizes).await
            }
            Err(e) => Err(e),
        };
        release();
        match result {
            Err(e) if self.owners.changed(&e) => Ok(Staged::Retry),
            result => result,
        }
    }

    async fn changed(
        &self,
        watch: &Watch,
        input: &Input,
        hash: String,
        sizes: WholeV2Sizes,
    ) -> Result<Staged, S::Error> {
        let id = &input.request.entry_id;
        let path = &input.path;
        let _guard = watch
            .request(resources(id, Some(path)))
            .resolve(self.owners)
            .await?;
        if self.store.current(&input.request).await?.is_none() {
            return Ok(Staged::Retry);
        }
        let local = self.store.local(id).await?;
        let local_path = match local.as_ref().and_then(|row| row.path.as_deref()) {
            Some(p) if !p.is_empty() && p != path && self.files.same(p, path).await? => p,
            _ => path,
        };
        let previous = match &local {
            Some(_) => None,
            None => self.store.entry(id).await?,
        };
        // Pull may have advanced the base during staging. Older queued rows
        // may lack an explicit base blob and hash.
        let base = self.store.remote(id).await?.unwrap_or_else(|| {
            let m = &input.request.mutation;
            Row {
                revision: Some(m.base_revision),
                blob_id: m.base_blob_id.clone().or_else(|| m.blob_id.clone()),
                hash: m.base_hash.clone().or_else(|| m.hash.clone()),
                ..Default::default()
            }
        });
        let mut update = mutation::prepare(
            self.writer,
            id,
            path,
            Some(&base),
            mutation::Edit::Upsert {
                local_path,
                hash: &hash,
                previous: local.as_ref().or(previous.as_ref()),
                stat: None,
            },
            None,
        )
        .await?;
        update.local.local_size = Some(sizes.logical().0);
        let outcome = if let Some(max) = self.file_limit.exceeded_by(sizes.stored()) {
            let reason = Reason::FileTooLarge;
            update.dirty.blocked = Some(mutation::Blocked {
                status: mutation::Status::Blocked,
                blocked_reason: reason,
                blocked_encrypted_size_bytes: sizes.stored().0,
                blocked_max_file_size_bytes: max,
            });
            Staged::Blocked(reason)
        } else {
            Staged::Retry
        };
        self.policy.check_push()?;
        self.store.apply(update.into()).await?;
        Ok(outcome)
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
        files: &[&Input],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), S::Error> {
        let watch = self.state.watch();
        let mut keys = Resources::default();
        let mut reasons = vec![None; files.len()];
        let mut aliases = None;
        // Check exclusions again after all disk lookups. Selection may change
        // while a later file in this batch is being inspected.
        for (file, reason) in files.iter().zip(&mut reasons) {
            if file.request.mutation.op != Operation::Delete {
                continue;
            }
            let found = self.files.lookup(&file.path).await?;
            let owner = match &found {
                Some(path) => self.delete_owner(path, &mut aliases).await?,
                None => None,
            };
            let current = self.store.current(&file.request).await?.is_some();
            let other = owner
                .as_ref()
                .is_some_and(|row| row.entry_id != file.request.entry_id);
            *reason = super::commit::verify_delete(current, found.is_some(), other);
            if reason.is_none() {
                keys.paths.extend(owner.and_then(|r| r.path));
            }
        }
        for (file, reason) in files.iter().zip(&mut reasons) {
            if reason.is_some() {
                continue;
            }
            if self.policy.excludes_alias(&file.path).await? {
                *reason = Some(Deferral::Excluded);
            } else if file.request.mutation.op == Operation::Delete {
                keys.entries.push(file.request.entry_id.clone());
                keys.paths.push(file.path.clone());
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

    pub async fn repair(
        &self,
        input: &Input,
        error: &ServerRejection,
        action: Action,
    ) -> Result<bool, S::Error> {
        if matches!(action, Action::Fail | Action::Stale) {
            return Err(self.files.rejected(error));
        }
        let request = &input.request;
        let id = &request.entry_id;
        let path = &input.path;
        let mutation = &request.mutation;
        let _guard = self
            .state
            .request(resources(id, Some(path)), None)
            .resolve(self.owners)
            .await?;
        let current = self.store.current(request).await?;
        if matches!(action, Action::Replace) {
            let Some(original) = current else {
                return Ok(false);
            };
            // History may pin the old blob. Authenticate a fresh identity
            // and change the local reference only if it still names that file.
            if mutation.op != Operation::Upsert {
                return Err(W::invalid("Only an upsert can replace its content"));
            }
            let identity = mutation
                .identity()
                .map_err(|_| W::invalid("Missing replacement content"))?;
            let mutation_id = self.writer.uuid()?;
            let sealed = ContentPlan::fresh(identity.hash(), || self.writer.uuid())?
                .seal(self.writer, id, path, mutation.base_revision)
                .await?;
            let blob_id = sealed.blob_id;
            let mut local = self
                .store
                .local(id)
                .await?
                .filter(|r| r.entry_id == *id && r.legacy_identity() == Some(identity));
            if let Some(row) = &mut local {
                row.blob_id = Some(blob_id.clone());
            }
            self.policy.check_push()?;
            self.store
                .replace(
                    id,
                    original,
                    Replacement {
                        mutation_id,
                        blob_id,
                        encrypted_metadata: sealed.encrypted_metadata,
                    },
                    local,
                )
                .await?;
            return Ok(false);
        }
        if current.is_none() {
            return Err(self.files.rejected(error));
        }
        self.policy.check_push()?;
        let copy = if matches!(action, Action::Copy) {
            Some(self.files.copy(path).await?)
        } else {
            None
        };
        self.store.clear_dirty(&request.mutation_id).await?;
        self.files
            .conflict(id, mutation.op, path, copy.as_deref())?;
        Ok(copy.is_some())
    }
}

#[cfg(test)]
mod tests;
