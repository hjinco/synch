//! Prepared direct blocks only. Keep the file grant while collecting, but
//! borrow the HTTP permit of just one member for the actual request.
mod collector;
mod commit;
mod journal;
mod put;
use super::*;
use collector::{Collector, Limit};
use http::batch::{self as wire, Direction as BatchDirection, Limits};
use sync_resources::memory::BatchMember;

struct Download<H: Host> {
    path: String,
    get: wire::Get,
    grant: Grant<H>,
    member: BatchMember,
}

struct Lane<H: Host> {
    commits: commit::Commits<H::Error>,
    upload_started: std::cell::Cell<bool>,
    uploads: Collector<put::Upload<H>, wire::Outcome, H::Error>,
    downloads: Collector<Download<H>, Option<Charged<H::Bytes>>, H::Error>,
}

impl<H: Host> Default for Lane<H> {
    fn default() -> Self {
        Self {
            commits: Default::default(),
            upload_started: Default::default(),
            uploads: Default::default(),
            downloads: Default::default(),
        }
    }
}

pub(super) struct Batches<H: Host> {
    quota: std::cell::Cell<bool>,
    solitary: std::cell::Cell<bool>,
    // Per-drain preparation starts small until the first negotiated batch.
    items: std::cell::Cell<u64>,
    metadata: commit::Commits<H::Error>,
    bulk_metadata: std::cell::Cell<bool>,
    journal: journal::Journal<H::Error>,
    notes: Lane<H>,
    bulk_notes: Lane<H>,
    attachments: Lane<H>,
}

impl<H: Host> Default for Batches<H> {
    fn default() -> Self {
        Self {
            quota: Default::default(),
            solitary: Default::default(),
            items: Default::default(),
            metadata: Default::default(),
            bulk_metadata: Default::default(),
            journal: Default::default(),
            notes: Default::default(),
            bulk_notes: Default::default(),
            attachments: Default::default(),
        }
    }
}

impl<H: Host> Batches<H> {
    pub(super) fn check_quota(&self) -> Result<(), H::Error> {
        if self.quota.get() {
            return Err(H::batch_error("quota_exceeded".into()));
        }
        Ok(())
    }

    // This hint applies only during a synchronous poll. A promoted save
    // or newly admitted sibling can change the next batching decision.
    pub(super) fn poll<R>(&self, solitary: bool, run: impl FnOnce() -> R) -> R {
        let previous = self.solitary.replace(solitary);
        let result = run();
        self.solitary.set(previous);
        result
    }

    // Only wait for peers in a window of independent moves and deletions.
    // A pending upload may be unable to start until an earlier job finishes.
    pub(super) fn set_bulk_metadata(&self, enabled: bool) {
        if self.bulk_metadata.replace(enabled) && !enabled {
            self.metadata.flush_tail();
        }
    }

    // Once every remaining job has joined a request, there is nothing
    // left to coalesce. Dispatch a partial group alongside its peers.
    pub(super) fn flush_tail(&self, active: usize) {
        let lanes = [&self.notes, &self.bulk_notes, &self.attachments];
        // Metadata cannot feed an upload. Once there is no queued work,
        // release its tail even if an unrelated file is slow to prepare.
        self.metadata.flush_tail();
        let transfers: usize = lanes
            .iter()
            .map(|lane| lane.uploads.waiting() + lane.downloads.waiting() + lane.commits.waiting())
            .sum();
        if transfers + self.metadata.waiting() != active {
            return;
        }
        // An upload can still supply another commit.
        let uploads_done = lanes.iter().all(|lane| lane.uploads.waiting() == 0);
        for lane in lanes {
            lane.downloads.flush_tail();
            lane.uploads.flush_tail();
            if uploads_done {
                lane.commits.flush_tail();
            }
        }
    }
}

impl From<Limits> for Limit {
    fn from(limits: Limits) -> Self {
        Self {
            items: limits.max_items(),
            bytes: limits.payload_limit(),
            coalesce_at: limits.max_items(),
            max_active: usize::MAX,
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) fn wide_batches(&self) -> bool {
        self.host
            .budget()
            .resource_limits()
            .is_some_and(|l| l.wide_batches())
    }

    pub(super) fn preparation_window(&self, direction: BatchDirection) -> Option<usize> {
        let budget = self.host.budget();
        let mut window = budget.preparation_window()?;
        if let Some(batches) = &self.batches {
            let limit = budget
                .scheduling_targets()?
                .batch_window(batches.items.get());
            window = window.min(limit);
        }
        // Range and sequential sources keep a file handle until the
        // pre-commit source check. Bytes alone cannot bound open handles.
        if direction == BatchDirection::Put
            && !matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
        {
            window = window.min(128);
        }
        Some(window as usize)
    }

    // Publish a drain-wide stop before returning a failure to a collector.
    // Its other members can complete in the same poll as the rejection.
    pub(super) fn stop_for_quota(&self) {
        if let Some(batches) = &self.batches {
            batches.quota.set(true);
        }
    }

    pub(super) fn observe_upload_error(&self, error: &H::Error) -> Option<String> {
        let code = H::server_code(error);
        if code.as_deref() == Some("quota_exceeded") {
            self.stop_for_quota();
        }
        code
    }

    pub(super) fn observe_commit(&self, decision: &Result<u64, ServerRejection>) {
        if let Err(rejection) = decision
            && rejection.code == "quota_exceeded"
        {
            self.stop_for_quota();
        }
    }

    pub(super) fn quota_exceeded(&self) -> bool {
        self.batches.as_ref().is_some_and(|b| b.quota.get())
    }

    fn lane(&self) -> Option<&Lane<H>> {
        let batches = self.batches.as_deref().filter(|b| !b.solitary.get())?;
        let pipeline = self.pipeline.as_ref()?;
        match pipeline.priority() {
            Priority::Note if pipeline.bulk() => Some(&batches.bulk_notes),
            Priority::Note => Some(&batches.notes),
            Priority::Attachment => Some(&batches.attachments),
            _ => None,
        }
    }

    fn batch_limits(
        &self,
        path: &str,
        direction: BatchDirection,
    ) -> Result<Option<Limits>, H::Error> {
        let Some(profile) = self.host.budget().resource_profile() else {
            return Ok(None);
        };
        let capabilities = self
            .host
            .session(
                path,
                match direction {
                    BatchDirection::Put => Direction::Upload,
                    BatchDirection::Get => Direction::Download,
                },
            )?
            .capabilities;
        let info = match direction {
            BatchDirection::Get => capabilities.block_get_batch,
            BatchDirection::Put => capabilities.block_put_batch,
        };
        let limits = info.map(|server| Limits::new(direction, server, profile));
        if let Some(batches) = &self.batches {
            batches
                .items
                .set(limits.map_or(1, |limit| limit.max_items() as u64));
        }
        Ok(limits)
    }

    async fn send_batch<'m>(
        &self,
        paths: Vec<String>,
        request: &http::Request,
        body: Option<&H::Bytes>,
        members: impl IntoIterator<Item = &'m mut BatchMember>,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let bytes = body.map_or_else(|| request.download_limit().unwrap_or(0), Bytes::len);
        let _demand = self
            .pipeline
            .as_ref()
            .ok_or_else(|| H::invalid("Missing batch pipeline"))?
            .queue_batch(bytes as u64, members)?;
        let direction = if body.is_some() {
            Direction::Upload
        } else {
            Direction::Download
        };
        for path in &paths {
            self.admit(path, direction).await?;
        }
        self.stage(ResourceStage::Http, async {
            self.dispatch_http(paths, direction, request, body, Hold::current())
                .await
        })
        .await
    }

    pub(super) async fn direct_bytes(
        &self,
        remote: &Remote,
        path: &str,
        root_id: Id,
    ) -> Result<Charged<H::Bytes>, H::Error> {
        let get = wire::Get {
            root_id,
            entry_id: remote.entry_id,
            revision: remote.revision,
            cipher_bytes: remote.root_cipher_bytes as usize,
        };
        if let Some(lane) = self.lane()
            && let Some(limits) = self.batch_limits(path, BatchDirection::Get)?
            && let Some(cost) = limits.cost(get.cipher_bytes)
            // Each grant covers its share of the framed response and host
            // copy. Reserve before enqueueing, including the entire header.
            && let Some(pipeline) = &self.pipeline
            && let Ok(member) = pipeline.batch_member(cost as u64, wire::HEADER as u64, Hold::default())
        {
            let entry = Download {
                path: path.to_owned(),
                get,
                grant: self.grant()?.clone(),
                member,
            };
            let _prepared = pipeline.transfer_slot();
            let result = lane
                .downloads
                .run(
                    entry,
                    cost,
                    limits.into(),
                    H::invalid,
                    self.host.batch_turn(),
                    async |jobs| {
                        if jobs.len() == 1 {
                            drop(jobs);
                            return Ok(vec![self.single_get(path, get).await.map(Some)]);
                        }
                        self.download_batch(limits, jobs).await
                    },
                )
                .await?;
            if let Some(body) = result {
                self.check(path, Direction::Download)?;
                return Ok(body);
            }
            // A well-framed per-item transient failure can retry once as a
            // direct GET. A damaged frame or failed authentication cannot.
            self.admit(path, Direction::Download).await?;
        }
        self.single_get(path, get).await
    }

    async fn single_get(&self, path: &str, get: wire::Get) -> Result<Charged<H::Bytes>, H::Error> {
        let request = http::direct(
            ContentRef::Block(get.root_id),
            get.entry_id,
            get.revision,
            get.cipher_bytes,
        )
        .map_err(H::invalid)?;
        let Reply::Ciphertext(bytes) = self.send(path, Direction::Download, request, None).await?
        else {
            return Err(H::invalid("Expected block ciphertext"));
        };
        self.grant()?.track(bytes)
    }

    async fn download_batch(
        &self,
        limits: Limits,
        mut jobs: Vec<Download<H>>,
    ) -> Result<Vec<Result<Option<Charged<H::Bytes>>, H::Error>>, H::Error> {
        let items: Vec<_> = jobs.iter().map(|j| j.get).collect();
        let request = wire::get(limits, &items).map_err(H::invalid)?;
        let paths = jobs.iter().map(|j| j.path.clone()).collect();
        let members = jobs.iter_mut().map(|j| &mut j.member);
        let Reply::Ciphertext(frame) = self.send_batch(paths, &request, None, members).await?
        else {
            return Err(H::invalid("Expected a block download batch"));
        };
        let replies = wire::blocks(limits, &items, &frame).map_err(H::invalid)?;
        drop(frame);
        Ok(jobs
            .into_iter()
            .zip(replies)
            .map(|(job, reply)| match reply {
                Ok(data) => job.grant.track(data).map(Some),
                Err(code)
                    if matches!(
                        code.as_str(),
                        "not_attempted" | "storage_timeout" | "object_read_failed"
                    ) =>
                {
                    Ok(None)
                }
                Err(code) => Err(H::batch_error(code)),
            })
            .collect())
    }
}
