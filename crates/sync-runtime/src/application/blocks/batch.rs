//! Prepared direct blocks only. Keep the file grant while collecting, but
//! borrow the HTTP permit of just one member for the actual request.
mod collector;
mod commit;
mod journal;
mod put;
use super::*;
use collector::{Collector, Limit};
use http::batch::{self as wire, Direction, Limits};

struct Download<H: Host> {
    path: String,
    get: wire::Get,
    grant: Grant<H>,
    buffers: Hold,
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

    pub(super) fn preparation_window(&self, direction: Direction) -> Option<usize> {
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
        if direction == Direction::Put
            && !matches!(self.host.reader(), Some(manifest::Reader::Snapshot { .. }))
        {
            window = window.min(128);
        }
        Some(window as usize)
    }

    pub(super) fn quota_exceeded(&self) -> bool {
        self.batches.as_ref().is_some_and(|b| b.quota.get())
    }

    fn lane(&self) -> Option<&Lane<H>> {
        let batches = self.batches.as_deref()?;
        let pipeline = self.pipeline.as_ref()?;
        match pipeline.priority() {
            Priority::Note if pipeline.bulk() => Some(&batches.bulk_notes),
            Priority::Note => Some(&batches.notes),
            Priority::Attachment => Some(&batches.attachments),
            _ => None,
        }
    }

    fn batch_limits(&self, path: &str, direction: Direction) -> Result<Option<Limits>, H::Error> {
        let Some(profile) = self.host.budget().resource_profile() else {
            return Ok(None);
        };
        let capabilities = self
            .host
            .session(path, direction == Direction::Put)?
            .capabilities;
        let info = match direction {
            Direction::Get => capabilities.block_get_batch,
            Direction::Put => capabilities.block_put_batch,
        };
        let limits = info.map(|server| Limits::new(direction, server, profile));
        if let Some(batches) = &self.batches {
            batches
                .items
                .set(limits.map_or(1, |limit| limit.max_items() as u64));
        }
        Ok(limits)
    }

    async fn send_batch(
        &self,
        paths: Vec<String>,
        request: &http::Request,
        body: Option<&H::Bytes>,
        hold: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let upload = body.is_some();
        for path in &paths {
            self.admit(path, upload).await?;
        }
        self.stage(ResourceStage::Http, async {
            let hold = Hold::group(vec![Hold::current(), hold]);
            self.dispatch_http(paths, upload, request, body, hold).await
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
            && let Some(limits) = self.batch_limits(path,Direction::Get)?
            && let Some(cost) = limits.cost(get.cipher_bytes)
            // Each grant covers its share of the framed response and host
            // copy. Reserve before enqueueing, including the entire header.
            && let Ok(buffers) = self.grant()?.hold(2 * (cost as u64 + 6))
        {
            let entry = Download {
                path: path.to_owned(),
                get,
                grant: self.grant()?.clone(),
                buffers,
            };
            let _prepared = self.pipeline.as_ref().and_then(|p| p.transfer_slot());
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
                            return Ok(vec![self.single_get(path, get).await.map(Some)]);
                        }
                        self.download_batch(limits, jobs).await
                    },
                )
                .await?;
            if let Some(body) = result {
                self.check(path, false)?;
                return Ok(body);
            }
            // A well-framed per-item transient failure can retry once as a
            // direct GET. A damaged frame or failed authentication cannot.
            self.admit(path, false).await?;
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
        let Reply::Ciphertext(bytes) = self.send(path, false, request, None).await? else {
            return Err(H::invalid("Expected block ciphertext"));
        };
        self.grant()?.track(bytes)
    }

    async fn download_batch(
        &self,
        limits: Limits,
        jobs: Vec<Download<H>>,
    ) -> Result<Vec<Result<Option<Charged<H::Bytes>>, H::Error>>, H::Error> {
        let items: Vec<_> = jobs.iter().map(|j| j.get).collect();
        let request = wire::get(limits, &items).map_err(H::invalid)?;
        let paths = jobs.iter().map(|j| j.path.clone()).collect();
        let hold = Hold::group(jobs.iter().map(|j| j.buffers.clone()).collect());
        let Reply::Ciphertext(frame) = self.send_batch(paths, &request, None, hold).await? else {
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
