use super::*;
use wire::Outcome;

pub(super) struct Upload<H: Host> {
    path: String,
    item: wire::Put,
    bytes: Charged<H::Bytes>,
    member: BatchMember,
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::transfer::v3) async fn send_direct_put(
        &self,
        path: &str,
        item: wire::Put,
        bytes: Charged<H::Bytes>,
        sending: Hold,
        single: impl AsyncFnOnce(Charged<H::Bytes>) -> Result<Outcome, H::Error>,
    ) -> Result<Outcome, H::Error> {
        let size = bytes.len();
        if let Some(lane) = self.lane()
            && let Some(limits) = self.batch_limits(path, BatchDirection::Put)?
            && let Some(cost) = limits.cost(size)
            && let Some(pipeline) = &self.pipeline
            && let Ok(member) = pipeline.batch_member(cost as u64, wire::HEADER as u64, sending)
        {
            let job = Upload {
                path: path.into(),
                item,
                bytes,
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
                            return Ok(vec![single(job.bytes).await]);
                        }
                        self.upload_batch(limits, jobs).await
                    },
                )
                .await;
        }
        single(bytes).await
    }

    async fn upload_batch(
        &self,
        limits: Limits,
        mut jobs: Vec<Upload<H>>,
    ) -> Result<Vec<Result<Outcome, H::Error>>, H::Error> {
        let (request, frame) = self
            .stage(ResourceStage::Cpu, async {
                let parts: Vec<_> = jobs.iter().map(|j| (j.item, &*j.bytes)).collect();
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
        Ok(results
            .into_iter()
            .map(|outcome| {
                match outcome {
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
