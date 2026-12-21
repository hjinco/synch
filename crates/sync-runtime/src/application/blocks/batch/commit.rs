//! A file joins only after its source check and durable Committing CAS.
//! Never wait for a sibling's disk, journal or network I/O before sending
//! an already verified mutation.
use super::*;
use crate::realtime::V3Proof;
use std::collections::HashSet;
use sync_content::v3::{OVERHEAD, SealedRevision};

// Leave room for the request envelope. Each serialized item includes all
// escaped metadata and the item separator.
const LIMIT: Limit = Limit {
    items: 100,
    bytes: 512 * 1024 - 1024,
    coalesce_in_flight: false,
};

type Decision = Result<u64, ServerRejection>;

struct Ready {
    mutation: Id,
    sealed: SealedRevision,
    path: String,
    created_at: f64,
}

impl Ready {
    fn request(&self) -> Result<V3Mutation<'_>, &'static str> {
        V3Mutation::new(
            self.mutation,
            &self.sealed,
            V3Proof::Transfer(self.mutation),
        )
    }
}

pub(in crate::application::blocks) struct Commits<E>(Collector<Ready, Decision, E>);

impl<E> Default for Commits<E> {
    fn default() -> Self {
        Self(Default::default())
    }
}

impl<E: Clone> Commits<E> {
    pub(in crate::application::blocks) async fn submit<
        H: Host<Error = E>,
        T: Tables<Error: Into<E>>,
    >(
        &self,
        blocks: &Blocks<'_, H, T>,
        id: Id,
        sealed: SealedRevision,
        journal: &StateRow,
    ) -> Result<Decision, E> {
        let revision = sealed.revision();
        let invalid = || H::invalid("Invalid commit journal");
        let pending = journal.dirty.as_ref().ok_or_else(invalid)?;
        if !journal.committing()
            || journal.upload_id() != Ok(id)
            || journal.entry_id != revision.entry_id.to_string()
            || journal.base.revision + 1 != revision.revision
            || pending.encrypted_metadata != sealed.wire()
        {
            return Err(invalid());
        }
        let item = Ready {
            mutation: id,
            sealed,
            created_at: pending.created_at,
            path: journal
                .local
                .as_ref()
                .and_then(|l| l.path.clone())
                .ok_or_else(invalid)?,
        };
        let bytes = serde_json::to_vec(&item.request().map_err(H::invalid)?)
            .map_err(|_| H::invalid("Invalid commit item"))?
            .len()
            + 1;
        self.0
            .run(
                item,
                bytes,
                LIMIT,
                H::invalid,
                blocks.host.batch_turn(),
                async |items| blocks.commit_group(items).await,
            )
            .await
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::application::blocks) fn commit_queue(
        &self,
        target: &File,
    ) -> Result<Option<&Commits<H::Error>>, H::Error> {
        let Some(lane) = self.lane() else {
            return Ok(None);
        };
        let Some(limits) = self.batch_limits(&target.path, Direction::Put)? else {
            return Ok(None);
        };
        Ok(limits
            .cost(target.file.length as usize + OVERHEAD)
            .map(|_| &lane.commits))
    }

    async fn commit_group(
        &self,
        items: Vec<Ready>,
    ) -> Result<Vec<Result<Decision, H::Error>>, H::Error> {
        let mut ids = HashSet::new();
        let mut entries = HashSet::new();
        let mut requests = Vec::with_capacity(items.len());
        for item in &items {
            self.check(&item.path, true)?;
            if !self.receipt_valid(item.created_at) {
                return Err(H::invalid("Reconcile the pending upload revision"));
            }
            if !ids.insert(item.mutation) || !entries.insert(item.sealed.revision().entry_id) {
                return Err(H::invalid("Duplicate transfer commit"));
            }
            requests.push(item.request().map_err(H::invalid)?);
        }
        let response = self.host.commit_batch(&requests).await?;
        self.check_generation()?;
        let mut replies = response.unique_replies();
        Ok(items
            .into_iter()
            .map(|item| {
                let revision = item.sealed.revision();
                let id = item.mutation.to_string();
                let reply = replies
                    .remove(&id)
                    .flatten()
                    .ok_or_else(|| H::invalid("Missing or duplicate transfer acknowledgement"))?;
                reply
                    .single(&revision.entry_id.to_string(), &id, revision.revision - 1)
                    .map_err(H::invalid)
            })
            .collect())
    }
}
