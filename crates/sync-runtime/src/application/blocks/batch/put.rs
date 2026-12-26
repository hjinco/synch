use super::*;
use upload::RetryBody;
use wire::Outcome;

pub(super) struct Upload<H: Host> {
    path: String,
    item: wire::Put,
    retry: RetryBody<H::Bytes, H::Error>,
    member: BatchMember,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    // Only a freshly encrypted block with a durable Sending journal reaches
    // this point. Reuse and recovery always operate on their own transfer.
    pub(in crate::application::blocks) async fn send_direct_put(
        &self,
        path: &str,
        item: wire::Put,
        retry: RetryBody<H::Bytes, H::Error>,
        sending: Hold,
        single: impl AsyncFnOnce(RetryBody<H::Bytes, H::Error>) -> Result<Outcome, H::Error>,
    ) -> Result<Outcome, H::Error> {
        let size = retry
            .bytes
            .as_deref()
            .ok_or_else(|| H::invalid("Missing block body"))?
            .len();
        if let Some(lane) = self.lane()
            && let Some(limits) = self.batch_limits(path, Direction::Put)?
            && let Some(cost) = limits.cost(size)
            // The original ciphertext stays with the retry journal. Keep
            // both the assembled buffer and its host copy alive on cancel.
            && let Some(pipeline) = &self.pipeline
            && let Ok(member) = pipeline.batch_member(cost as u64, wire::HEADER as u64, sending)
        {
            let job = Upload {
                path: path.into(),
                item,
                retry,
                member,
            };
            let prepared = pipeline.transfer_slot();
            let mut window: Limit = limits.into();
            // A full first batch on a slow uplink delays the first receipt.
            // Subsequent batches use the negotiated limits as usual.
            if prepared.is_some() && !lane.upload_started.replace(true) {
                window.items = window.items.min(4);
            }
            return lane
                .uploads
                .run(
                    job,
                    cost,
                    window,
                    H::invalid,
                    self.host.batch_turn(),
                    async move |mut jobs| {
                        if jobs.len() == 1 {
                            let job = jobs.pop().unwrap();
                            drop(job.member);
                            return Ok(vec![single(job.retry).await]);
                        }
                        self.upload_batch(limits, jobs).await
                    },
                )
                .await;
        }
        single(retry).await
    }

    async fn upload_batch(
        &self,
        limits: Limits,
        mut jobs: Vec<Upload<H>>,
    ) -> Result<Vec<Result<Outcome, H::Error>>, H::Error> {
        let (request, frame) = self
            .stage(ResourceStage::Cpu, async {
                let parts: Vec<_> = jobs
                    .iter()
                    .map(|j| (j.item, j.retry.bytes.as_deref().unwrap()))
                    .collect();
                wire::put(limits, &parts).map_err(H::invalid)
            })
            .await?;
        let paths = jobs.iter().map(|j| j.path.clone()).collect();
        let members = jobs.iter_mut().map(|j| &mut j.member);
        let Reply::Json(reply) = self
            .send_batch(paths, &request, Some(&frame), members)
            .await?
        else {
            return Err(H::invalid("Expected a block upload batch"));
        };
        drop(frame);
        let items: Vec<_> = jobs.iter().map(|j| j.item).collect();
        let results = wire::outcomes(&items, reply).map_err(H::invalid)?;
        let quota = results
            .iter()
            .any(|outcome| matches!(outcome, Outcome::Rejected(code) if code == "quota_exceeded"));
        if quota {
            self.stop_for_quota();
        }
        Ok(jobs
            .into_iter()
            .zip(results)
            .map(|(mut job, outcome)| {
                // A missing or malformed reply never reaches here. Ambiguous
                // items keep their ciphertext and their original dispatch IDs.
                match outcome {
                    Outcome::Sealed | Outcome::Receipt => job.retry.bytes = None,
                    // Pending writes can still be open. Resume status checks
                    // after the quota stop, keeping the exact retry payload.
                    Outcome::Pending | Outcome::NotAttempted if quota => {
                        return Err(H::batch_error("quota_exceeded".into()));
                    }
                    _ => {}
                }
                Ok(outcome)
            })
            .collect())
    }
}
