//! Body transfers join after checking their source. Metadata edits use a durable dispatch.
//! Transfers retain their byte grant. Metadata-only changes release it
//! while the socket is busy and reacquire it before verifying the receipt.
use super::*;
use std::collections::HashSet;
use sync_content::v3::{OVERHEAD, SealedRevision};
use sync_protocol::realtime::V3Proof;
use sync_trace::evidence::{
    Subject,
    push::{CheckAt, Push},
};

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
    fn prepare(
        id: Id,
        sealed: SealedRevision,
        journal: &StateRow,
    ) -> Result<(Self, usize), &'static str> {
        let invalid = || "Invalid commit journal";
        let pending = journal.dirty.as_ref().ok_or_else(invalid)?;
        crate::execution::observation::commit_proof(journal, id, &sealed)?;
        let source = Some(journal.base.path.clone().ok_or_else(invalid)?);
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
        item.sized()
    }

    fn sized(self) -> Result<(Self, usize), &'static str> {
        let bytes = serde_json::to_vec(&self.request()?)
            .map_err(|_| "Invalid commit item")?
            .len()
            + 1;
        Ok((self, bytes))
    }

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

pub(in crate::transfer::v3) struct Commits<E> {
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
    pub(in crate::transfer::v3) async fn submit<H: Host<Error = E>, T: Tables<Error: Into<E>>>(
        &self,
        blocks: &Blocks<'_, H, T>,
        id: Id,
        sealed: SealedRevision,
        journal: &StateRow,
    ) -> Result<Decision, E> {
        let (item, bytes) = Ready::prepare(id, sealed, journal).map_err(H::invalid)?;
        blocks.observe_edit(journal, || Push::RequestChecked { same: true });
        self.enqueue(blocks, item, bytes).await
    }

    pub(in crate::transfer::v3) async fn submit_upload<
        H: Host<Error = E>,
        T: Tables<Error: Into<E>>,
    >(
        &self,
        blocks: &Blocks<'_, H, T>,
        mutation: Id,
        sealed: SealedRevision,
        path: &str,
    ) -> Result<Decision, E> {
        let (item, bytes) = Ready {
            mutation,
            sealed,
            path: path.into(),
            source: None,
            created_at: blocks.host.now(),
        }
        .sized()
        .map_err(H::invalid)?;
        self.enqueue(blocks, item, bytes).await
    }

    async fn enqueue<H: Host<Error = E>, T: Tables<Error: Into<E>>>(
        &self,
        blocks: &Blocks<'_, H, T>,
        item: Ready,
        bytes: usize,
    ) -> Result<Decision, E> {
        let metadata = item.source.is_some();
        // Wide pipelines can fill a commit while earlier groups are on the
        // wire. A metadata-only group never needs a payload reservation.
        let wide = blocks.wide_batches();
        let prepared = blocks.pipeline.as_ref().and_then(|p| p.transfer_slot());
        let coalesce = if metadata {
            blocks
                .batches
                .as_ref()
                .is_some_and(|b| b.bulk_metadata.get())
        } else {
            prepared.is_some()
        };
        let limit = if coalesce {
            Limit {
                max_active: if wide { 16 } else { LIMIT.max_active },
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
    pub(in crate::transfer::v3) fn metadata_commits(&self) -> Option<&Commits<H::Error>> {
        self.host.stages()?;
        Some(&self.batches.as_ref()?.metadata)
    }

    pub(in crate::transfer::v3) fn waiting_metadata(&self) -> usize {
        self.batches.as_ref().map_or(0, |b| b.metadata.waiting())
    }

    pub(in crate::transfer::v3) fn commit_queue(
        &self,
        target: &File,
    ) -> Result<Option<&Commits<H::Error>>, H::Error> {
        let Some(lane) = self.lane() else {
            return Ok(None);
        };
        let Some(limits) = self.batch_limits(&target.path, BatchDirection::Put)? else {
            return Ok(None);
        };
        Ok(limits
            .cost(target.file.length as usize + OVERHEAD)
            .map(|_| &lane.commits))
    }

    // The path locks and dispatch journals are shared by the rotation.
    // The wire still has independent receipts and per-request size limits.
    pub(in crate::transfer::v3) async fn commit_rotation(
        &self,
        entries: &[StateRow],
    ) -> Result<Vec<Decision>, H::Error> {
        let invalid = || H::invalid("Invalid rotation dispatch");
        let mut group = Vec::new();
        let mut bytes = 0;
        let mut results = Vec::new();
        for state in entries {
            let p = state.dirty.as_ref().ok_or_else(invalid)?;
            let info = p.v3.as_ref().ok_or_else(invalid)?;
            let source = state.base.path.as_deref().ok_or_else(invalid)?;
            let path = state
                .local
                .as_ref()
                .and_then(Row::live_path)
                .ok_or_else(invalid)?;
            let revision = Revision {
                entry_id: state.entry_id.parse().map_err(H::invalid)?,
                revision: state.base.revision.checked_add(1).ok_or_else(invalid)?,
                op: Operation::Upsert,
                content_ref: info.content_ref,
            };
            let (sealed, metadata) = self
                .crypto(
                    self.host
                        .cipher()
                        .v3(self.vault, self.version)
                        .reopen_for_commit(revision, &p.encrypted_metadata),
                )
                .await?;
            if metadata.path != path
                || metadata.sha256.as_ref().map(digest) != p.hash
                || metadata.length != info.length
                || metadata.content_key_version != info.content_key_version
                || p.queued_block()
                || !dispatch::metadata_only(state, info)
            {
                return Err(invalid());
            }
            let (item, size) =
                Ready::prepare(p.mutation_id.parse().map_err(H::invalid)?, sealed, state)
                    .map_err(H::invalid)?;
            if size > LIMIT.bytes {
                return Err(invalid());
            }
            if group.len() == LIMIT.items || bytes + size > LIMIT.bytes {
                for reply in self.commit_group(std::mem::take(&mut group)).await? {
                    results.push(reply?);
                }
                bytes = 0;
            }
            self.admit(source, Direction::Upload).await?;
            self.admit(path, Direction::Upload).await?;
            group.push(item);
            bytes += size;
        }
        for reply in self.commit_group(group).await? {
            results.push(reply?);
        }
        Ok(results)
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
                self.check(source, Direction::Upload)?;
            }
            self.check(&item.path, Direction::Upload)?;
            let retained = self.receipt_valid(item.created_at);
            self.submission(
                item.sealed.revision().entry_id,
                item.mutation,
                None,
                Push::ReceiptWindow {
                    at: CheckAt::Batch,
                    retained,
                },
            );
            if !retained {
                return Err(H::invalid("Reconcile the pending upload revision"));
            }
            if !ids.insert(item.mutation) || !entries.insert(item.sealed.revision().entry_id) {
                return Err(H::invalid("Duplicate transfer commit"));
            }
            requests.push(item.request().map_err(H::invalid)?);
        }
        let batch = self.push_note(Subject::default(), Push::Batch);
        let record = |event| {
            if batch.is_some() {
                for item in &items {
                    self.submission(item.sealed.revision().entry_id, item.mutation, batch, event);
                }
            }
        };
        record(Push::Dispatch { batch: true });
        let response = self
            .submit_upload(Submission::Batch(&requests), batch, |status| {
                record(Push::Response(status))
            })
            .await?;
        let mut replies = response.unique_replies();
        Ok(items
            .into_iter()
            .map(|item| {
                let revision = item.sealed.revision();
                let id = item.mutation.to_string();
                let result = replies
                    .remove(&id)
                    .flatten()
                    .ok_or_else(|| H::invalid("Missing or duplicate transfer acknowledgement"))
                    .and_then(|reply| {
                        reply
                            .single(&revision.entry_id.to_string(), &id, revision.revision - 1)
                            .inspect(|decision| self.observe_commit(decision))
                            .map_err(H::invalid)
                    });
                if batch.is_some() {
                    self.submission(
                        revision.entry_id,
                        item.mutation,
                        batch,
                        evidence::response(&result),
                    );
                }
                result
            })
            .collect())
    }
}
