//! Restage whole-file uploads when the source changes.
use super::{Request, Staged, prepare::Input};
use crate::{
    execution::{
        coordinator::{self, Watch},
        mutation::{self, Writer},
    },
    transfer::v2::push::{blocked::Reason, workspace::*},
};
use sync_content::blob::WholeV2Sizes;
use sync_vault_store::{self as store, Row};

#[derive(Debug, PartialEq)]
pub(in crate::transfer::v2::push) enum UploadResult<T = ()> {
    Ready(T),
    Quota,
    Deferred,
    Changed { hash: String, sizes: WholeV2Sizes },
}

impl<T> UploadResult<T> {
    pub(super) fn map_ready<U>(self, f: impl FnOnce(T) -> U) -> UploadResult<U> {
        match self {
            Self::Ready(value) => UploadResult::Ready(f(value)),
            Self::Deferred => UploadResult::Deferred,
            Self::Quota => UploadResult::Quota,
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
> Workspace<'_, S, O, V, W, P>
{
    pub async fn block(&self, request: &Request, block: Reason) -> Result<bool, S::Error> {
        let _guard = self
            .state
            .request(resources(&request.entry_id, None), None)
            .resolve(self.owners)
            .await?;
        if let Some(row) = self.store.current(request.key()).await? {
            self.policy.check_push()?;
            self.store
                .status(
                    row,
                    Status {
                        status: store::Status::Blocked,
                        blocked_reason: block,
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
            Ok(UploadResult::Deferred) => Ok(Staged::Deferred),
            Ok(UploadResult::Quota) => Ok(Staged::Quota),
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
        self.policy.check_push()?;
        self.store.apply(update.into()).await?;
        Ok(Staged::Retry)
    }
}
