//! HTTP admission and transport holds for a single block session.
use super::*;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn send(
        &self,
        path: &str,
        direction: Direction,
        request: impl std::borrow::Borrow<http::Request>,
        body: Option<&H::Bytes>,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let request = request.borrow();
        let _demand =
            self.transport(body.map_or_else(|| request.download_limit().unwrap_or(0), Bytes::len))?;
        self.stage(
            ResourceStage::Http,
            self.execute(path, direction, request, body),
        )
        .await
    }

    pub(super) async fn execute(
        &self,
        path: &str,
        direction: Direction,
        request: &http::Request,
        body: Option<&H::Bytes>,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let hold = self.http_hold(request, body)?;
        self.dispatch_http(vec![path.to_owned()], direction, request, body, hold)
            .await
    }

    fn http_hold(
        &self,
        request: &http::Request,
        body: Option<&H::Bytes>,
    ) -> Result<Hold, H::Error> {
        // A scheduled PUT already owns the transport copy. Give the
        // transport the permit too, including across detached retries.
        let hold = match (self.pipeline.is_some(), body, request.download_limit()) {
            (true, Some(_), _) => Hold::current(),
            (_, Some(bytes), _) => self.grant()?.hold(bytes.len() as u64)?,
            (scheduled, _, Some(limit)) => {
                let bytes = self.grant()?.hold(limit as u64)?;
                if scheduled {
                    Hold::retain((bytes, Hold::current()))
                } else {
                    bytes
                }
            }
            _ => Hold::current(),
        };
        Ok(hold)
    }

    // Keep the reservation guard with the HTTP body, including when a
    // cancelled Rust future leaves a browser promise running.
    pub(super) async fn begin_upload(
        &self,
        path: &str,
        request: http::Request,
        body: Option<&H::Bytes>,
        sending: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        let _demand = self.transport(body.map_or(0, Bytes::len))?;
        self.stage(ResourceStage::Http, async {
            let hold = Hold::group(vec![self.http_hold(&request, body)?, sending]);
            self.dispatch_http(
                vec![path.to_owned()],
                Direction::Upload,
                &request,
                body,
                hold,
            )
            .await
        })
        .await
    }

    pub(super) fn check_http(host: &H, generation: Option<u64>) -> Result<(), H::Error> {
        host.budget().check()?;
        if let Some(queue) = host.stages() {
            queue.check(generation.ok_or_else(|| H::invalid("Closed block session"))?)?;
        }
        Ok(())
    }

    pub(super) async fn dispatch_http(
        &self,
        paths: Vec<String>,
        direction: Direction,
        request: &http::Request,
        body: Option<&H::Bytes>,
        hold: Hold,
    ) -> Result<Reply<H::Bytes>, H::Error> {
        // Recheck on every host admission, including a credential refresh.
        // A stopped upload must still be able to query its status.
        let sending = self.batches.as_ref().filter(|_| body.is_some()).cloned();
        let host = self.host.clone();
        let generation = self.generation;
        let budget = self.host.budget();
        let started = (self.pipeline.is_some() && budget.resource_limits().is_some())
            .then(|| self.host.now());
        let single = paths.len() == 1;
        let reply = request
            .send_held(self.host.http(), body, hold, move || {
                Self::check_http(&host, generation)?;
                if let Some(batches) = &sending {
                    batches.check_quota()?;
                }
                let mut session = None;
                for path in &paths {
                    let current = host.session(path, direction)?;
                    if session.is_some_and(|first| first != current) {
                        return Err(H::invalid("Changed block session"));
                    }
                    session = Some(current);
                }
                session.ok_or_else(|| H::invalid("Empty transfer"))
            })
            .await
            .inspect_err(|error| {
                if direction == Direction::Upload {
                    self.observe_upload_error(error);
                }
            })?;
        if let Some(started) = started
            && self.check_generation().is_ok()
        {
            // Count actual ciphertext, never a GET limit or a control response.
            let bytes = match &reply {
                Reply::Ciphertext(data) => data.len(),
                _ => body.map_or(0, Bytes::len),
            };
            let finished = self.host.now();
            if bytes == 0 {
                budget.control_completed(started, finished);
            } else {
                let sample = sync_resources::memory::HttpSample {
                    started,
                    finished,
                    bytes: bytes as u64,
                    note_ms: self.note_queued.map(|queued| finished - queued),
                };
                if single && matches!(reply, Reply::Ciphertext(_)) && sample.note_ms.is_none() {
                    budget.download_completed(sample);
                } else {
                    budget.http_completed(sample);
                }
            }
        }
        Ok(reply)
    }
}
