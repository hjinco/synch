//! Store mutations share the coordinator with pull and local events. Never
//! retain an entry lock while reserving upload memory or waiting on the server.
use super::{
    blocked::Reason,
    commit::{Action, Request, ServerRejection},
    prepare::Input,
    service::{Deferral, Open, Staged},
};
use crate::{
    Operation,
    coordinator::{self, Coordinator, Resources, Watch},
    local::{Spellings, Stat},
    mutation::{self, Context, Row, Update, Writer},
};
use serde::{Deserialize, Serialize};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    status: crate::store::Status,
    blocked_reason: Option<Reason>,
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
        row.blocked_reason = self.blocked_reason.map(|reason| reason.as_str().into());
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

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Sizes {
    pub stored_bytes: u64,
    pub plaintext_bytes: f64,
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
    pub limit: u64,
}

#[derive(Debug, PartialEq)]
pub enum UploadResult {
    Ready,
    Quota,
    TooLarge { stored_bytes: u64 },
    Changed { hash: String, sizes: Sizes },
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
        bytes: u64,
    ) -> Result<Option<u64>, S::Error> {
        if super::blocked::fits(self.limit, Some(bytes)) {
            return Ok(None);
        }
        let local = self.store.local(&input.request.entry_id).await?;
        let cached = local
            .as_ref()
            .and_then(|row| row.cached_hash(&input.path, stat));
        Ok((cached.is_some() && cached == input.request.mutation.hash.as_deref()).then_some(bytes))
    }

    pub async fn block(&self, request: &Request, bytes: Option<u64>) -> Result<bool, S::Error> {
        let _guard = self
            .state
            .request(resources(&request.entry_id, None), None)
            .resolve(self.owners)
            .await?;
        if let Some(row) = self.store.current(request).await? {
            self.policy.check_push()?;
            self.store
                .status(
                    row,
                    Status {
                        status: crate::store::Status::Blocked,
                        blocked_reason: Some(if bytes.is_some() {
                            Reason::FileTooLarge
                        } else {
                            Reason::IncompatiblePath
                        }),
                        blocked_encrypted_size_bytes: bytes,
                        blocked_max_file_size_bytes: bytes
                            .and((self.limit != 0).then_some(self.limit)),
                    },
                )
                .await?;
            return Ok(true);
        }
        Ok(false)
    }

    // Admission precedes the watch. Only a ready upload may retain its byte
    // reservation while the service waits for the rest of the batch.
    pub async fn stage(
        &self,
        input: &Input,
        upload: impl Future<Output = Result<UploadResult, S::Error>>,
        release: impl FnOnce(),
    ) -> Result<Staged, S::Error> {
        let watch = self.state.watch();
        let result = match upload.await {
            Ok(UploadResult::Ready) => return Ok(Staged::Ready),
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
        sizes: Sizes,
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
        update.local.local_size = Some(sizes.plaintext_bytes);
        let blocked = !super::blocked::fits(self.limit, Some(sizes.stored_bytes));
        if blocked {
            update.dirty.blocked = Some(mutation::Blocked {
                status: mutation::Status::Blocked,
                blocked_reason: "file_too_large",
                blocked_encrypted_size_bytes: sizes.stored_bytes,
                blocked_max_file_size_bytes: self.limit,
            });
        }
        self.policy.check_push()?;
        self.store.apply(update.into()).await?;
        Ok(if blocked {
            Staged::Blocked
        } else {
            Staged::Retry
        })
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
            let mutation_id = self.writer.uuid()?;
            let blob_id = self.writer.uuid()?;
            let context = Context {
                entry_id: id,
                revision: mutation
                    .base_revision
                    .checked_add(1)
                    .filter(|r| *r <= super::ports::MAX_SAFE_REVISION)
                    .ok_or_else(|| W::invalid("Invalid push revision"))?,
                op: mutation.op,
                blob_id: Some(&blob_id),
            };
            let encrypted_metadata = self
                .writer
                .encrypt(path, mutation.hash.as_deref(), context)
                .await?;
            let mut local = self
                .store
                .local(id)
                .await?
                .filter(|r| r.blob_id == mutation.blob_id && r.hash == mutation.hash);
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
                        encrypted_metadata,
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
