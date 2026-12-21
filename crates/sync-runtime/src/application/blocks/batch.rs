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
    metadata: commit::Commits<H::Error>,
    journal: journal::Journal<H::Error>,
    notes: Lane<H>,
    bulk_notes: Lane<H>,
    attachments: Lane<H>,
}

impl<H: Host> Default for Batches<H> {
    fn default() -> Self {
        Self {
            quota: Default::default(),
            metadata: Default::default(),
            journal: Default::default(),
            notes: Default::default(),
            bulk_notes: Default::default(),
            attachments: Default::default(),
        }
    }
}

// With two requests already running, let more small notes share the
// next round trip. A smaller server or device limit always wins.
const READY_NOTES: usize = 24;

impl From<Limits> for Limit {
    fn from(limits: Limits) -> Self {
        Self {
            items: limits.max_items(),
            bytes: limits.payload_limit(),
            coalesce_at: READY_NOTES,
            max_active: usize::MAX,
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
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
        Ok(info.map(|server| Limits::new(direction, server, profile)))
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
            let _prepared = self.pipeline.as_ref().and_then(|p| p.batch_slot());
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
