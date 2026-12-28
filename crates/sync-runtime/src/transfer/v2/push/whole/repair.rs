//! Resolve legacy rejections against the original pending entry under lock.
use super::prepare::Input;
use crate::{
    execution::{
        coordinator,
        mutation::{ContentPlan, Writer},
        publication::ServerRejection,
    },
    transfer::v2::push::{commit::Action, workspace::*},
};
use sync_content::Operation;

impl<
    S: Entries,
    O: coordinator::Store<Error = S::Error>,
    V: Files<Error = S::Error>,
    W: Writer<Error = S::Error>,
    P: FilePolicy<S::Error>,
> Workspace<'_, S, O, V, W, P>
{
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
        let current = self.store.current(request.key()).await?;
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
