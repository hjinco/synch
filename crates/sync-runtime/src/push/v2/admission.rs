//! Whole-file admission, restaging after a source change, and retries when
//! a live v2 policy changes. Never carry this limit into another protocol.
use super::{Request, Staged, prepare::Input};
use crate::{
    blob::{StoredBytes, WholeV2Sizes},
    coordinator::{self, Coordinator, Resources, Watch},
    local::Stat,
    mutation::{self, Row, Writer},
    push::{
        blocked::{Changes, Reason, UploadBlock},
        workspace::*,
    },
    store::{self, Mutation, Op, Tables, read},
};
use sync_content::upload::V2FileLimit;

#[derive(Debug, PartialEq)]
pub(in crate::push) enum UploadResult<T = ()> {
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

impl<
    S: Entries,
    O: coordinator::Store<Error = S::Error>,
    V: Files<Error = S::Error>,
    W: Writer<Error = S::Error>,
    P: FilePolicy<S::Error>,
> Workspace<'_, S, O, V, W, P, V2FileLimit>
{
    pub async fn oversized(
        &self,
        input: &Input,
        stat: Stat,
        bytes: StoredBytes,
    ) -> Result<Option<StoredBytes>, S::Error> {
        if self.limits.exceeded_by(bytes).is_none() {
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
        if let Some(row) = self.store.current(request.key()).await? {
            self.policy.check_push()?;
            let bytes = block.stored_bytes();
            self.store
                .status(
                    row,
                    Status {
                        status: crate::store::Status::Blocked,
                        blocked_reason: block.reason(),
                        blocked_encrypted_size_bytes: bytes,
                        blocked_max_file_size_bytes: bytes.and(self.limits.maximum()),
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
        if self.store.current(input.request.key()).await?.is_none() {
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
        let mut update = mutation::EditIntent {
            entry_id: id,
            remote_path: path,
            base: Some(&base),
            edit: mutation::Edit::Upsert {
                local_path,
                hash: &hash,
                previous: local.as_ref().or(previous.as_ref()),
                stat: None,
            },
        }
        .prepare(self.writer, None)
        .await?;
        update.local.local_size = Some(sizes.logical().0);
        let outcome = if let Some(max) = self.limits.exceeded_by(sizes.stored()) {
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
}

/// A policy update can wait behind a local edit. Recheck the mutation under
/// the same entry lock used by push before making it eligible for upload.
pub(in crate::push) async fn unblock<S: Tables, O: coordinator::Store, E>(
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
