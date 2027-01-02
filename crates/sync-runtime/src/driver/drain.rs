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
    scheduler: &Scheduler,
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
    scheduler
        .observer()
        .note(|| sync_trace::HostEvent::Recover { count: ids.len() });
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
    claim: &mut Claim<'_>,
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
            schedule
                .borrow_mut()
                .engine
                .requeue(sync_trace::Requeue::Disconnected, None);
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
            claim.observer.note(|| sync_trace::HostEvent::Dispatch {
                delivery: delivery.sequence(),
            });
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
                claim.discarded();
                return Ok(true);
            }
            action = match schedule.borrow_mut().engine.completed(delivery, completed) {
                Report::Stale => return Ok(true),
                Report::Next(next) => Some(next),
                Report::Complete => None,
            };
            claim.advance(action.as_ref());
        }
        if !current() {
            return Ok(true);
        }
        if !stale.is_empty() {
            recover(io, scheduler, &session, &current, &stale).await?;
        }
        if !current() {
            return Ok(true);
        }
        schedule.borrow_mut().succeeded();
        scheduler.timers.set(io, Timer::SyncRetry, None);
        if !current() {
            return Ok(true);
        }
        action = schedule.borrow_mut().engine.begin(run);
        claim.advance(action.as_ref());
    }
    Ok(true)
}

impl Schedule {
    fn succeeded(&mut self) {
        self.consecutive_changes = 0;
        self.engine.succeeded();
    }

    // Count accepted failures independently of timers. Periodic sync has no
    // retry timer, and an unrelated failure can already have armed one.
    fn failed(
        &mut self,
        delivery: Option<Delivery>,
        kind: Option<errors::Kind>,
    ) -> Option<errors::SyncFailure> {
        let changed = matches!(kind, Some(errors::Kind::TransferChanged));
        let decision = self
            .engine
            .failed(delivery, kind, self.consecutive_changes)?;
        self.consecutive_changes = if changed {
            self.consecutive_changes.saturating_add(1)
        } else {
            0
        };
        Some(decision)
    }
}

impl Claim<'_> {
    // A new recording may start while the previous delivery is in flight.
    fn advance(&mut self, next: Option<&Issued>) {
        self.delivery = next.map(|issued| issued.delivery);
        self.observer = self.scheduler.observer();
    }
    fn discarded(&self) {
        if let Some(delivery) = self.delivery {
            self.observer.note(|| sync_trace::HostEvent::Discarded {
                delivery: delivery.sequence(),
            });
        }
    }
}

struct Claim<'a> {
    observer: sync_trace::Observer,
    scheduler: &'a Scheduler,
    store: StoreWatch,
    run: u64,
    delivery: Option<Delivery>,
}

// A reserved turn can be dropped before its first poll or during host I/O.
// Return only unfinished work. A new store or run owns its own requests.
impl Drop for Claim<'_> {
    fn drop(&mut self) {
        if self.store.current() {
            let mut schedule = self.scheduler.schedule.borrow_mut();
            if schedule.is_current(self.run)
                && self.delivery.is_some()
                && schedule.engine.issued() == self.delivery
            {
                schedule
                    .engine
                    .requeue(sync_trace::Requeue::Cancelled, None);
            }
        }
    }
}

pub fn drain<D: Driver>(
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
        observer: scheduler.observer(),
        delivery: Some(issued.delivery),
        scheduler,
        store: scheduler.watch_store(),
        run,
    });
    async move {
        let Some(mut claim) = claim else {
            return Ok(());
        };
        let already_surfaced = io.observe_realtime_errors();
        // A whole drain owns one transfer future. Keep the nested scan,
        // timer and reconnect callbacks independent of its stack size.
        let work = Box::pin(batches(&mut claim, io, &current, first));
        let disconnected = match work.await {
            Ok(true) => return Ok(()),
            Ok(false) => true,
            Err(error) => {
                if !schedule.borrow().is_current(run) {
                    claim.discarded();
                    return Ok(());
                }
                let kind = io.classify(&error)?;
                if !schedule.borrow().is_current(run) {
                    claim.discarded();
                    return Ok(());
                }
                if !current() {
                    claim.discarded();
                    // Preserve ordinary host errors (including attachment-change
                    // diagnostics) without acting on the previous vault's policy.
                    if kind.is_none() && !already_surfaced(&error) {
                        io.surface(&error)?;
                    }
                    return Ok(());
                }
                let Some(failure) = schedule.borrow_mut().failed(claim.delivery, kind) else {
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
