//! Local work captures the session generation before listing or path admission.
use super::{Hold, Priority, Purpose, Stage, StageQueue, Work};
use std::rc::Rc;
use sync_platform::Bytes;

#[derive(Clone)]
pub struct LocalStages<B, E> {
    queue: Option<Rc<StageQueue<B, E>>>,
    generation: u64,
    now: fn() -> f64,
}

impl<B: Bytes + Clone + 'static, E: Clone> LocalStages<B, E> {
    pub fn new(queue: Option<&Rc<StageQueue<B, E>>>, now: fn() -> f64) -> Self {
        Self {
            queue: queue.cloned(),
            generation: queue.and_then(|q| q.generation()).unwrap_or_default(),
            now,
        }
    }

    /// Limit outstanding hash futures even when a host advertises more workers.
    pub fn scan_width(&self, requested: usize) -> usize {
        self.queue.as_ref().map_or(requested, |queue| {
            let limits = queue.limits;
            let readers = limits.cpu_jobs.min(limits.disk_reads);
            requested.min((readers + limits.lookahead) as usize)
        })
    }

    pub fn check(&self) -> Result<(), E> {
        self.queue
            .as_ref()
            .map_or(Ok(()), |q| q.check(self.generation))
    }

    pub async fn guard<T>(&self, work: impl Future<Output = Result<T, E>>) -> Result<T, E> {
        match &self.queue {
            Some(queue) => queue.guard(self.generation, work).await,
            None => work.await,
        }
    }

    async fn run<T>(
        &self,
        work: Work,
        run: impl AsyncFnOnce(Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        let Some(queue) = &self.queue else {
            return run(Hold::default()).await;
        };
        self.guard(async {
            let queued = (self.now)();
            let grant = queue.request(self.generation, work).await?;
            queue.check(self.generation)?;
            let started = (self.now)();
            let hold = grant.reservation.hold(work.bytes)?;
            let result = grant.permit.scope(run(hold)).await;
            drop(grant);
            queue
                .budget
                .record_stage(work.stage, started - queued, (self.now)() - started);
            result
        })
        .await
    }

    pub async fn disk<T>(&self, run: impl AsyncFnOnce(Hold) -> Result<T, E>) -> Result<T, E> {
        self.run(
            Work {
                priority: Priority::Background,
                purpose: Purpose::Other,
                stage: Stage::Disk,
                bytes: 0,
            },
            run,
        )
        .await
    }

    pub async fn metadata<T>(&self, work: impl Future<Output = Result<T, E>>) -> Result<T, E> {
        self.run(
            Work {
                priority: Priority::Note,
                purpose: Purpose::Control,
                stage: Stage::Cpu,
                bytes: 0,
            },
            async move |_| work.await,
        )
        .await
    }

    pub async fn hash<T>(
        &self,
        purpose: Purpose,
        bytes: u64,
        run: impl AsyncFnOnce(Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        let priority = if matches!(purpose, Purpose::Note) {
            Priority::Note
        } else {
            Priority::Attachment
        };
        self.run(
            Work {
                priority,
                purpose,
                stage: Stage::ReadAndHash,
                bytes,
            },
            run,
        )
        .await
    }

    /// The watcher already reserved its bytes before taking the path lock.
    pub async fn event<T>(
        &self,
        purpose: Purpose,
        work: impl Future<Output = Result<T, E>>,
    ) -> Result<T, E> {
        self.run(
            Work {
                priority: Priority::Interactive,
                purpose,
                stage: Stage::ReadAndHash,
                bytes: 0,
            },
            async move |_| work.await,
        )
        .await
    }
}
