//! One payload owns its byte grant across the whole attempt. A stage only
//! borrows permits while it is actually using the corresponding host resource.
use super::*;
use std::cell::Cell;
use sync_content::v3::{MAX_BLOCK, OVERHEAD};

pub(super) enum OperationKind {
    Upload { length: u64, interactive: bool },
    Download { manifest: bool, snapshot: bool },
    Metadata { upload: bool },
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

    pub(super) async fn reserved(
        &self,
        path: &str,
        bytes: u64,
        purpose: Purpose,
        kind: OperationKind,
    ) -> Result<Blocks<'_, H, T>, H::Error> {
        let whole = match kind {
            OperationKind::Download { snapshot, .. } => snapshot,
            OperationKind::Upload { .. } | OperationKind::Metadata { .. } => {
                matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
            }
        };
        let (pipeline, grant, note_queued) = if let Some(queue) = self.host.stages() {
            use OperationKind::*;
            let upload = matches!(kind, Upload { .. } | Metadata { upload: true });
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
                    self.timed(work.stage, queued, self.admit(path, upload))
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
        self.check_generation()?;
        let start = self.host.now();
        let result = task.await;
        let finished = self.host.now();
        let budget = self.host.budget();
        budget.record_stage(stage, start - queued, finished - start);
        if result.is_ok()
            && matches!(stage, ResourceStage::Cpu | ResourceStage::Disk)
            && self.check_generation().is_ok()
        {
            budget.local_completed(stage, start, finished);
        }
        if stage == ResourceStage::Http
            && let Err(error) = &result
            && budget.resource_limits().is_some()
            && H::http_congested(error)
            && self.check_generation().is_ok()
        {
            budget.http_congested(finished);
        }
        result
    }

    pub(super) fn http_window(&self) -> usize {
        self.pipeline
            .as_ref()
            .map_or(1, sync_resources::memory::Pipeline::http_window)
    }

    pub(super) async fn http_stage<R>(
        &self,
        max_concurrent: usize,
        task: impl Future<Output = Result<R, H::Error>>,
    ) -> Result<R, H::Error> {
        let task = std::pin::pin!(task);
        if let Some(pipeline) = &self.pipeline {
            let queued = self.host.now();
            pipeline
                .http_stage(max_concurrent, async |_, _| {
                    self.timed(ResourceStage::Http, queued, task).await
                })
                .await
        } else {
            self.control(ResourceStage::Http, task).await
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
    pub(super) async fn boundary(&self, path: &str, upload: bool) -> Result<(), H::Error> {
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
            self.admit(path, upload).await?;
        }
        Ok(())
    }
}
