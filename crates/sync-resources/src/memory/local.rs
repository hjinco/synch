//! Local work captures the session generation before listing or path admission.
use super::{
    ContentReservation, Hold, Lease, Priority, Purpose, Stage, StageQueue, Work, shared::Scope,
};
use std::{
    cell::RefCell,
    rc::{Rc, Weak},
};
use sync_platform::Bytes;

#[derive(Clone)]
pub struct LocalStages<B, E> {
    queue: Option<Rc<StageQueue<B, E>>>,
    generation: u64,
    // Only the observer owns the reservation. A growth retry must drop
    // it before waiting for a replacement on the same budget.
    event: RefCell<Weak<Lease<Scope, B>>>,
    now: fn() -> f64,
}

impl<B: Bytes + Clone + 'static, E: Clone> LocalStages<B, E> {
    pub fn new(queue: Option<&Rc<StageQueue<B, E>>>, now: fn() -> f64) -> Self {
        Self {
            queue: queue.cloned(),
            event: RefCell::default(),
            generation: queue.and_then(|q| q.generation()).unwrap_or_default(),
            now,
        }
    }

    /// Limit outstanding hash futures even when a host advertises more workers.
    pub fn scan_width(&self, requested: usize) -> usize {
        self.queue.as_ref().map_or(requested, |queue| {
            let targets = queue.budget.scheduling_targets().unwrap();
            let readers = targets.cpu_jobs.min(targets.disk_reads);
            requested.min((readers + targets.lookahead) as usize)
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

    /// Bind the stages of this single watcher event, including the final
    /// metadata write, to its pre-lock reservation.
    pub fn bind_event(&self, grant: &ContentReservation<B, E>) -> Result<(), E> {
        if let Some(queue) = &self.queue {
            queue.check(self.generation)?;
            if !Rc::ptr_eq(&queue.budget.inner, &grant.budget.inner) {
                return Err((queue.budget.invalid)(
                    "Watcher reservation belongs to another budget.",
                ));
            }
            self.event.replace(Rc::downgrade(&grant.lease));
        }
        Ok(())
    }

    /// A delete can need CPU and disk after claiming its paths, even
    /// though it never reads file content.
    pub async fn reserve_delete(&self) -> Result<Option<ContentReservation<B, E>>, E> {
        let Some(queue) = &self.queue else {
            return Ok(None);
        };
        let grant = self.guard(queue.budget.request_bounded(0)).await?;
        self.bind_event(&grant)?;
        Ok(Some(grant))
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
            let parent = self.event.borrow().upgrade();
            let (permit, hold) = if let Some(lease) = parent {
                let reservation = ContentReservation {
                    lease,
                    budget: queue.budget.clone(),
                };
                let permit = queue
                    .continuation(self.generation, work, reservation.hold(0)?)
                    .await?;
                (permit.clone(), permit)
            } else {
                // A scan has no parent grant. Admit its snapshot and both
                // permits atomically, including when the file must run alone.
                let policy = if work.stage == Stage::ReadAndHash && work.bytes != 0 {
                    queue.budget.whole_file_policy(work.bytes, work.purpose)
                } else {
                    queue.policy(work)
                };
                let grant = queue.request_priced(self.generation, work, policy).await?;
                (grant.permit, grant.reservation.hold(work.bytes)?)
            };
            queue.check(self.generation)?;
            let started = (self.now)();
            let result = permit.scope(run(hold)).await;
            let finished = (self.now)();
            queue.complete(
                self.generation,
                super::Completion {
                    stage: work.stage,
                    queued,
                    started,
                    finished,
                    outcome: if result.is_ok() {
                        super::StageOutcome::Complete
                    } else {
                        super::StageOutcome::Failed
                    },
                },
            )?;
            drop(permit);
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
