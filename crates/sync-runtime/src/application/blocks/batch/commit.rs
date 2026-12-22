//! A file joins only after its source check and durable dispatch CAS.
//! Transfers retain their byte grant. Metadata-only changes release it
//! while the socket is busy and reacquire it before verifying the receipt.
use super::*;
use crate::realtime::V3Proof;
use std::collections::HashSet;
use sync_content::v3::{OVERHEAD, SealedRevision};

// Leave room for the request envelope. Each serialized item includes all
// escaped metadata and the item separator.
const LIMIT: Limit = Limit {
    items: 100,
    bytes: 512 * 1024 - 1024,
    coalesce_at: 0,
    max_active: 8,
};

type Decision = Result<u64, ServerRejection>;

struct Ready {
    mutation: Id,
    sealed: SealedRevision,
    path: String,
    // Renames must authorize both names. A deletion has only a source.
    source: Option<String>,
    created_at: f64,
}

impl Ready {
    fn request(&self) -> Result<V3Mutation<'_>, &'static str> {
        V3Mutation::new(
            self.mutation,
            &self.sealed,
            if self.source.is_some() {
                V3Proof::MetadataOnly
            } else {
                V3Proof::Transfer(self.mutation)
            },
        )
    }
}

pub(in crate::application::blocks) struct Commits<E> {
    collector: Collector<Ready, Decision, E>,
}

impl<E> Default for Commits<E> {
    fn default() -> Self {
        Self {
            collector: Default::default(),
        }
    }
}

impl<E> Commits<E> {
    pub(super) fn waiting(&self) -> usize {
        self.collector.waiting()
    }

    pub(super) fn flush_tail(&self) {
        self.collector.flush_tail();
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
        let metadata = pending
            .v3
            .as_deref()
            .is_some_and(|v| dispatch::metadata_only(journal, v));
        let dispatched = if metadata {
            !pending.queued_block() && pending.upload_attempt().is_none()
        } else {
            journal.committing()
        };
        if !dispatched
            || journal.upload_id() != Ok(id)
            || journal.entry_id != revision.entry_id.to_string()
            || journal.base.revision + 1 != revision.revision
            || pending.encrypted_metadata != sealed.wire()
        {
            return Err(invalid());
        }
        let source = if metadata {
            Some(journal.base.path.clone().ok_or_else(invalid)?)
        } else {
            None
        };
        let item = Ready {
            mutation: id,
            sealed,
            created_at: pending.created_at,
            path: journal
                .local
                .as_ref()
                .and_then(|l| l.path.as_ref())
                .or(source.as_ref())
                .ok_or_else(invalid)?
                .clone(),
            source,
        };
        let bytes = serde_json::to_vec(&item.request().map_err(H::invalid)?)
            .map_err(|_| H::invalid("Invalid commit item"))?
            .len()
            + 1;
        // Only compact transfers replace preparation work. The independent
        // metadata lane never holds back a short final dispatch.
        let prepared = blocks.pipeline.as_ref().and_then(|p| p.transfer_slot());
        let limit = if prepared.is_some() && !metadata {
            Limit {
                // Keep a second wave of direct uploads publishing on wide
                // desktop pipelines. Metadata and mobile retain their cap.
                max_active: if blocks
                    .host
                    .budget()
                    .resource_limits()
                    .is_some_and(|l| l.wide_batches())
                {
                    16
                } else {
                    LIMIT.max_active
                },
                coalesce_at: LIMIT.items,
                ..LIMIT
            }
        } else {
            LIMIT
        };
        self.collector
            .run(
                item,
                bytes,
                limit,
                H::invalid,
                blocks.host.batch_turn(),
                async |items| blocks.commit_group(items).await,
            )
            .await
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::application::blocks) fn metadata_commits(&self) -> Option<&Commits<H::Error>> {
        self.host.stages()?;
        Some(&self.batches.as_ref()?.metadata)
    }

    pub(in crate::application::blocks) fn waiting_metadata(&self) -> usize {
        self.batches.as_ref().map_or(0, |b| b.metadata.waiting())
    }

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
            if let Some(source) = &item.source
                && source != &item.path
            {
                self.check(source, true)?;
            }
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
