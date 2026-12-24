use super::*;
use sync_core::planner::control::{Delivery, Issued, Recovery, Report, RetryPlan};

#[allow(async_fn_in_trait)]
pub trait Driver: Control + errors::FailureHost<Self::Error> {
    type Session;
    fn observe_realtime_errors(&self) -> impl Fn(&Self::Error) -> bool {
        |_| false
    }
    async fn connect(&self) -> Result<Option<Self::Session>, Self::Error>;
    async fn pull(&self, session: &Self::Session) -> Result<(), Self::Error>;
    async fn push(
        &self,
        session: &Self::Session,
        run: u64,
        priority: Vec<String>,
    ) -> Result<PushResult, Self::Error>;
    async fn quota(&self) -> Result<(), Self::Error>;
    async fn base(&self, session: &Self::Session, id: &str) -> Result<Option<u64>, Self::Error>;
    async fn deferred(&self, session: &Self::Session, id: &str) -> Result<bool, Self::Error>;
    async fn recover(&self, session: &Self::Session, ids: Vec<String>) -> Result<(), Self::Error>;
    fn stale(&self) -> Self::Error;
}

async fn unresolved<D: Driver>(
    io: &D,
    session: &D::Session,
    current: &impl Fn() -> bool,
    stale: &[Stale],
) -> Result<Vec<String>, D::Error> {
    let mut probe = Recovery::new(stale);
    while let Some(id) = probe.next() {
        if !current() {
            return Ok(Vec::new());
        }
        let base = io.base(session, id).await?;
        if !current() {
            return Ok(Vec::new());
        }
        let deferred = probe.needs_marker(base) && io.deferred(session, id).await?;
        probe.observed(base, deferred);
    }
    Ok(probe.finish())
}

async fn recover<D: Driver>(
    io: &D,
    session: &D::Session,
    current: impl Fn() -> bool,
    stale: &[Stale],
) -> Result<(), D::Error> {
    let ids = unresolved(io, session, &current, stale).await?;
    if !current() || ids.is_empty() {
        return Ok(());
    }
    #[cfg(feature = "test-support")]
    io.planned_turn(trace::Turn::Recover(&ids));
    io.recover(session, ids).await?;
    if !current() {
        return Ok(());
    }
    let remaining = unresolved(io, session, &current, stale).await?;
    if current() && !remaining.is_empty() {
        return Err(io.stale());
    }
    Ok(())
}

// Never borrow the schedule across a host call. A notification can enqueue
// more work or stop and restart the runtime while this generation is waiting.
async fn batches<D: Driver>(
    claim: &Claim<'_>,
    io: &D,
    current: impl Fn() -> bool,
    mut action: Option<Issued>,
) -> Result<bool, D::Error> {
    let scheduler = claim.scheduler;
    let run = claim.run;
    let schedule = &scheduler.schedule;
    while action.is_some() && current() {
        let connected = io.connect().await?;
        if !current() {
            return Ok(true);
        }
        let Some(session) = connected else {
            schedule.borrow_mut().engine.requeue(None);
            return Ok(false);
        };
        let mut stale = vec![];
        while let Some(Issued {
            delivery,
            action: next,
        }) = action
        {
            #[cfg(feature = "test-support")]
            io.planned_turn((&next).into());
            let completed = match next {
                Action::Pull => {
                    io.pull(&session).await?;
                    Completed::Pull
                }
                Action::Push { priority_entry_ids } => {
                    let result = io.push(&session, run, priority_entry_ids).await?;
                    stale = result.stale_mutations;
                    Completed::Push {
                        has_more: result.has_more,
                        should_pull_after_push: result.should_pull_after_push,
                        stop_reason: result.stop_reason,
                    }
                }
                Action::Stop {
                    reason: StopReason::StorageQuotaExceeded,
                } => {
                    // The quota callback can restart sync or fail. Only stop the
                    // generation that exceeded the quota, even on callback failure.
                    let result = io.quota().await;
                    if current() && io.stop_active()? {
                        io.stopped(errors::Stopped::Quota)?;
                    }
                    result?;
                    return Ok(true);
                }
            };
            if !current() {
                return Ok(true);
            }
            action = match schedule.borrow_mut().engine.completed(delivery, completed) {
                Report::Stale => return Ok(true),
                Report::Next(next) => Some(next),
                Report::Complete => None,
            };
            claim
                .delivery
                .set(action.as_ref().map(|issued| issued.delivery));
        }
        if !current() {
            return Ok(true);
        }
        if !stale.is_empty() {
            recover(io, &session, &current, &stale).await?;
        }
        if !current() {
            return Ok(true);
        }
        schedule.borrow_mut().engine.succeeded();
        scheduler.timers.set(io, Timer::SyncRetry, None);
        if !current() {
            return Ok(true);
        }
        action = schedule.borrow_mut().engine.begin(run);
        claim
            .delivery
            .set(action.as_ref().map(|issued| issued.delivery));
    }
    Ok(true)
}

pub trait Runtime: Driver {
    fn retry(&self, retry: Retry) -> Result<(), Self::Error>;
}

// A reserved turn can be dropped before its first poll or during host I/O.
// Return only unfinished work. A new store or run owns its own requests.
struct Claim<'a> {
    scheduler: &'a Scheduler,
    store: StoreWatch,
    run: u64,
    delivery: Cell<Option<Delivery>>,
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        if self.store.current() {
            let mut schedule = self.scheduler.schedule.borrow_mut();
            if schedule.is_current(self.run)
                && self.delivery.get().is_some()
                && schedule.engine.issued() == self.delivery.get()
            {
                schedule.engine.requeue(None);
            }
        }
    }
}

pub fn drain<D: Runtime>(
    scheduler: &Scheduler,
    run: u64,
    io: &D,
) -> impl Future<Output = Result<(), D::Error>> {
    // Claim synchronously. A pull queued before the first poll must still
    // interrupt a push and run in the next batch.
    let schedule = &scheduler.schedule;
    let current = scheduler.transfer_current(run);
    let first = schedule.borrow_mut().engine.begin(run);
    let claim = first.as_ref().map(|issued| Claim {
        delivery: Cell::new(Some(issued.delivery)),
        scheduler,
        store: scheduler.watch_store(),
        run,
    });
    async move {
        let Some(claim) = claim else {
            return Ok(());
        };
        let already_surfaced = io.observe_realtime_errors();
        // A whole drain owns one transfer future. Keep the nested scan,
        // timer and reconnect callbacks independent of its stack size.
        let work = Box::pin(batches(&claim, io, &current, first));
        let disconnected = match work.await {
            Ok(true) => return Ok(()),
            Ok(false) => true,
            Err(error) => {
                if !schedule.borrow().is_current(run) {
                    return Ok(());
                }
                let kind = io.classify(&error)?;
                if !schedule.borrow().is_current(run) {
                    return Ok(());
                }
                if !current() {
                    // Preserve ordinary host errors (including attachment-change
                    // diagnostics) without acting on the previous vault's policy.
                    if kind.is_none() && !already_surfaced(&error) {
                        io.surface(&error)?;
                    }
                    return Ok(());
                }
                let Some(failure) = schedule
                    .borrow_mut()
                    .engine
                    .failed(claim.delivery.get(), kind)
                else {
                    return Ok(());
                };
                match failure {
                    errors::SyncFailure::Stop(stop) => return errors::stop_for(io, &error, stop),
                    errors::SyncFailure::Retry { surface, .. } => {
                        if surface && !already_surfaced(&error) {
                            io.surface(&error)?;
                        }
                    }
                }
                false
            }
        };
        if !current() {
            return Ok(());
        }
        if !scheduler.timers.gates().can_retry(disconnected) {
            return Ok(());
        }
        let deferred = Schedule::deferred(schedule, io);
        if !current() {
            return Ok(());
        }
        let delays = if deferred {
            Default::default()
        } else {
            io.delays().into()
        };
        if !current() {
            return Ok(());
        }
        let retry = schedule.borrow_mut().engine.retry(
            disconnected,
            scheduler.timers.gates(),
            deferred,
            delays,
        );
        match retry {
            RetryPlan::Wait => Ok(()),
            RetryPlan::Scheduled => io.scheduled(true),
            RetryPlan::Arm(retry) => {
                scheduler
                    .timers
                    .set(io, Timer::SyncRetry, Some(retry.delay_ms));
                if current() {
                    io.retry(retry.into())
                } else {
                    Ok(())
                }
            }
        }
    }
}
