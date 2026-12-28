//! One payload owns its byte grant across the whole attempt. A stage only
//! borrows permits while it is actually using the corresponding host resource.
use super::*;
use std::cell::Cell;
use sync_content::v3::{MAX_BLOCK, OVERHEAD};
use sync_resources::memory::{Completion, StageOutcome};

pub(super) enum OperationKind {
    Upload { length: u64, interactive: bool },
    Download { manifest: bool, snapshot: bool },
    Metadata(Direction),
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    fn generation(&self) -> Result<u64, H::Error> {
        self.generation
            .ok_or_else(|| H::invalid("Closed block session"))
    }

    pub(super) fn check_generation(&self) -> Result<(), H::Error> {
        match self.host.stages() {
            Some(queue) => queue.check(self.generation()?),
            None => self.host.budget().check(),
        }
    }

    // Box before constructing the guard future. Otherwise every caller's
    // state machine carries the full transfer until its first poll.
    pub(super) fn guarded<R>(
        &self,
        work: impl Future<Output = Result<R, H::Error>>,
    ) -> impl Future<Output = Result<R, H::Error>> {
        let work = Box::pin(work);
        async move {
            match self.host.stages() {
                Some(queue) => queue.guard(self.generation()?, work).await,
                None => work.await,
            }
        }
    }

    pub(super) async fn reserve_move(
        &self,
        path: &str,
        direction: Direction,
        cost: pricing::MoveCost,
    ) -> Result<Blocks<'_, H, T>, H::Error> {
        let mut attempt = self
            .reserved(
                path,
                cost.bytes,
                Purpose::Other,
                OperationKind::Metadata(direction),
            )
            .await?;
        attempt.host.limit_verification(cost.verification_limit);
        Ok(attempt)
    }

    /// New uploads and receipt verification share the same reservation
    /// outcomes. The caller still rechecks its preconditions after admission.
    pub(super) async fn reserve_edit(
        &self,
        state: &StateRow,
        path: &str,
        cost: Option<pricing::UploadCost>,
        kind: OperationKind,
    ) -> Result<Option<(Blocks<'_, H, T>, pricing::UploadCost)>, H::Error> {
        use sync_trace::evidence::push::{Push, Resource};
        let Some(cost) = cost else {
            self.observe_edit(state, || Push::Resource(Resource::Unavailable));
            return Ok(None);
        };
        let result = self
            .reserved(path, cost.bytes, upload_purpose(path), kind)
            .await;
        self.observe_edit(state, || {
            Push::Resource(if result.is_ok() {
                Resource::Reserved
            } else {
                Resource::Failed
            })
        });
        Ok(Some((result?, cost)))
    }

    pub(super) async fn reserved(
        &self,
        path: &str,
        bytes: u64,
        purpose: Purpose,
        kind: OperationKind,
    ) -> Result<Blocks<'_, H, T>, H::Error> {
        let whole = match kind {
            OperationKind::Download { snapshot, .. } => snapshot,
            OperationKind::Upload { .. } | OperationKind::Metadata(_) => {
                matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
            }
        };
        let (pipeline, grant, note_queued) = if let Some(queue) = self.host.stages() {
            use OperationKind::*;
            let direction = match kind {
                Upload { .. } => Direction::Upload,
                Download { .. } => Direction::Download,
                Metadata(direction) => direction,
            };
            let send = match kind {
                Upload { length, .. } => length.min(MAX_BLOCK as u64) + OVERHEAD as u64,
                _ => 0,
            };
            let priority = match kind {
                Upload {
                    interactive: true, ..
                } => Priority::Interactive,
                Download { manifest: true, .. } => Priority::Bulk,
                Upload { length, .. } if length > MAX_BLOCK as u64 => Priority::Bulk,
                _ if matches!(purpose, Purpose::Note | Purpose::Control) => Priority::Note,
                _ => Priority::Attachment,
            };
            let work = Work {
                stage: ResourceStage::Disk,
                priority,
                purpose,
                // The upload estimate already includes the transport copy.
                bytes: bytes
                    .checked_sub(send)
                    .ok_or_else(|| H::invalid("Invalid block cost"))?,
            };
            let queued = self.host.now();
            let pipeline = if whole {
                queue
                    .start_whole_file(self.generation()?, work, send)
                    .await?
            } else {
                queue.start(self.generation()?, work, send).await?
            };
            // Admission can outlive a change of rules or reader capabilities.
            pipeline
                .stage(work.stage, async |_, _| {
                    self.timed(work.stage, queued, self.admit(path, direction))
                        .await
                })
                .await?;
            let grant = pipeline.reservation().clone();
            let note_queued =
                matches!(priority, Priority::Interactive | Priority::Note).then_some(queued);
            (Some(pipeline), grant, note_queued)
        } else if whole {
            (
                None,
                self.host
                    .budget()
                    .request_whole_file(bytes, purpose)
                    .await?,
                None,
            )
        } else {
            (
                None,
                self.host.budget().request_for(bytes, purpose).await?,
                None,
            )
        };
        Ok(Blocks {
            batches: self.batches.clone(),
            host: self.host.for_grant(&grant),
            grant: Some(grant),
            note_queued,
            generation: self.generation,
            pipeline,
            vault: self.vault,
            version: self.version,
            tables: self.tables,
            rejections: self.rejections,
            coordinator: self.coordinator,
        })
    }

    async fn timed<R>(
        &self,
        stage: ResourceStage,
        queued: f64,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        let queue = self
            .host
            .stages()
            .ok_or_else(|| H::invalid("Missing block stage queue"))?;
        let generation = self.generation()?;
        queue.check(generation)?;
        let started = self.host.now();
        let result = task.await;
        let finished = self.host.now();
        let outcome = match &result {
            Ok(_) => StageOutcome::Complete,
            Err(error) if stage == ResourceStage::Http && H::http_congested(error) => {
                StageOutcome::Congested
            }
            Err(_) => StageOutcome::Failed,
        };
        queue.complete(
            generation,
            Completion {
                stage,
                queued,
                started,
                finished,
                outcome,
            },
        )?;
        result
    }

    /// The active operation owns its payload across stage futures. Queue
    /// demand before waiting for HTTP and keep the ticket alive for retries.
    pub(super) fn transport(&self, bytes: usize) -> Result<Hold, H::Error> {
        match &self.pipeline {
            Some(pipeline) if bytes > 0 => pipeline.queue_transfer(bytes as u64),
            _ => Ok(Hold::default()),
        }
    }

    pub(super) async fn stage<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        let task = std::pin::pin!(task);
        if let Some(pipeline) = &self.pipeline {
            let queued = self.host.now();
            pipeline
                .stage(stage, async |_, _| self.timed(stage, queued, task).await)
                .await
        } else {
            self.control(stage, task).await
        }
    }

    // Standalone metadata and lease stages can use the control allowance
    // even when the associated file is a bulk transfer.
    pub(super) async fn control<R>(
        &self,
        stage: ResourceStage,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        let Some(queue) = self.host.stages() else {
            return task.await;
        };
        let queued = self.host.now();
        let permit = if let Some(pipeline) = &self.pipeline {
            pipeline.control(stage).await?
        } else {
            queue
                .request(
                    self.generation()?,
                    Work {
                        stage,
                        purpose: Purpose::Control,
                        priority: Priority::Note,
                        bytes: 0,
                    },
                )
                .await?
                .permit
        };
        let result = permit.scope(self.timed(stage, queued, task)).await;
        drop(permit);
        self.check_generation()?;
        result
    }

    pub(super) async fn crypto<R>(
        &self,
        task: impl Future<Output = Result<R, sync_content::crypto::Error<H::Error>>>,
    ) -> Result<R, H::Error> {
        self.stage(ResourceStage::Cpu, async {
            task.await.map_err(|error| match error {
                sync_content::crypto::Error::UploadSourceChanged => {
                    H::invalidated(TransferChange::UploadSource)
                }
                other => other.into_host(H::invalid),
            })
        })
        .await
    }

    // A ready in-memory host can finish every operation in a single poll.
    // Give the rest of the drain a turn with no stage permits held.
    pub(super) async fn boundary(&self, path: &str, direction: Direction) -> Result<(), H::Error> {
        if self.pipeline.is_some() {
            let yielded = Cell::new(false);
            std::future::poll_fn(|cx| {
                if yielded.replace(true) {
                    std::task::Poll::Ready(())
                } else {
                    cx.waker().wake_by_ref();
                    std::task::Poll::Pending
                }
            })
            .await;
            self.admit(path, direction).await?;
        }
        Ok(())
    }
}
