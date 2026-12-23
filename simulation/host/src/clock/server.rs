//! One shared server admission queue per simulation. Client latency and
//! response transfer are outside the server permit. Bun IPC never moves time.
use super::{Clock, Lane, queue::Queue};
use crate::trace::Kind;
use std::cell::Cell;

#[derive(Clone, Copy, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerModel {
    pub request_limit: usize,
    #[serde(default)]
    pub processing_ms: f64,
    #[serde(default)]
    pub storage_ms: f64,
}

impl ServerModel {
    pub(super) fn valid(self) -> bool {
        (1..=4096).contains(&self.request_limit)
            && [self.processing_ms, self.storage_ms]
                .iter()
                .all(|ms| ms.is_finite() && *ms >= 0.)
    }
}

#[derive(Clone, Copy, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerStats {
    pub server_requests: usize,
    pub peak_server_requests: usize,
    pub server_queue_ms: f64,
    pub server_processing_ms: f64,
    pub server_storage_ms: f64,
}

pub(super) struct Server {
    model: ServerModel,
    queue: Queue,
    stats: Cell<ServerStats>,
}

impl Server {
    pub(super) fn new(model: ServerModel) -> Self {
        Self {
            model,
            queue: Queue::new(model.request_limit),
            stats: Cell::default(),
        }
    }

    pub(super) fn reset(&self) {
        assert!(self.queue.idle());
        self.stats.set(ServerStats::default());
    }
}

impl Clock {
    pub(crate) fn modeled_server(&self) -> bool {
        self.0.borrow().server.is_some()
    }

    pub(crate) async fn process(&self, storage: bool) {
        let Some(server) = self.0.borrow().server.clone() else {
            return;
        };
        let span = self.queue(Kind::Server);
        let queued = self.now();
        let _slot = server.queue.enter().await;
        span.start();
        server.stats.update(|mut s| {
            s.server_requests += 1;
            s.server_queue_ms += self.now() - queued;
            s.peak_server_requests = s.peak_server_requests.max(server.queue.active());
            s
        });
        self.wait(Lane::Timer, server.model.processing_ms).await;
        server.stats.update(|mut s| {
            s.server_processing_ms += server.model.processing_ms;
            s
        });
        if storage {
            self.wait(Lane::Timer, server.model.storage_ms).await;
            server.stats.update(|mut s| {
                s.server_storage_ms += server.model.storage_ms;
                s
            });
        }
        span.complete(0);
    }

    pub fn server_stats(&self) -> Option<ServerStats> {
        self.0.borrow().server.as_ref().map(|s| s.stats.get())
    }

    #[cfg(feature = "api")]
    pub(crate) fn record_ipc(&self, time: std::time::Duration) {
        self.0.borrow_mut().api_ms += time.as_secs_f64() * 1000.;
    }

    pub fn api_ms(&self) -> f64 {
        self.0.borrow().api_ms
    }
}
