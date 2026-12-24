use super::*;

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
    stale: &[Stale],
) -> Result<Vec<String>, D::Error> {
    let mut ids = vec![];
    for item in stale {
        if io
            .base(session, &item.entry_id)
            .await?
            .is_some_and(|base| base <= item.base_revision)
            && !io.deferred(session, &item.entry_id).await?
        {
            ids.push(item.entry_id.clone());
        }
    }
    Ok(ids)
}

async fn recover<D: Driver>(
    io: &D,
    session: &D::Session,
    current: impl Fn() -> bool,
    stale: &[Stale],
) -> Result<(), D::Error> {
    let ids = unresolved(io, session, stale).await?;
    if !current() || ids.is_empty() {
        return Ok(());
    }
    io.recover(session, ids).await?;
    if !current() {
        return Ok(());
    }
    let remaining = unresolved(io, session, stale).await?;
    if current() && !remaining.is_empty() {
        return Err(io.stale());
    }
    Ok(())
}

// Never borrow the schedule across a host call. A notification can enqueue
// more work or stop and restart the runtime while this generation is waiting.
async fn batches<D: Driver>(
    scheduler: &Scheduler,
    run: u64,
    io: &D,
    current: impl Fn() -> bool,
    mut action: Option<Action>,
) -> Result<bool, D::Error> {
    let schedule = &scheduler.schedule;
    while action.is_some() && current() {
        let connected = io.connect().await?;
        if !current() {
            return Ok(true);
        }
        let Some(session) = connected else {
            schedule.borrow_mut().requeue(None);
            return Ok(false);
        };
        let mut stale = vec![];
        while let Some(next) = action {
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
            action = schedule.borrow_mut().advance_batch(run, completed);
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
        schedule.borrow_mut().reset_retry();
        scheduler.timers.set(io, Timer::SyncRetry, None);
        if !current() {
            return Ok(true);
        }
        action = schedule.borrow_mut().begin_batch(run);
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
}

impl Drop for Claim<'_> {
    fn drop(&mut self) {
        if self.store.current() {
            let mut schedule = self.scheduler.schedule.borrow_mut();
            if schedule.is_current(self.run) {
                schedule.requeue(None);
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
    let first = schedule.borrow_mut().begin_batch(run);
    let claim = first.as_ref().map(|_| Claim {
        scheduler,
        store: scheduler.watch_store(),
        run,
    });
    async move {
        let _claim = claim;
        let already_surfaced = io.observe_realtime_errors();
        let work = batches(scheduler, run, io, &current, first);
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
                match errors::sync_failure(kind) {
                    errors::SyncFailure::Stop(stop) => return errors::stop_for(io, &error, stop),
                    errors::SyncFailure::Retry { priority, surface } => {
                        schedule.borrow_mut().requeue(priority);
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
        if scheduler.timers.armed(Timer::SyncRetry)
            || (disconnected && scheduler.timers.armed(Timer::Reconnect))
        {
            return Ok(());
        }
        let deferred = Schedule::deferred(schedule, io);
        if !current() {
            return Ok(());
        }
        if deferred {
            return io.scheduled(true);
        }
        let (base, max) = io.delays();
        if !current() {
            return Ok(());
        }
        let retry = schedule
            .borrow_mut()
            .next_retry(base.unwrap_or(1_000.), max.unwrap_or(30_000.));
        scheduler
            .timers
            .set(io, Timer::SyncRetry, Some(retry.delay_ms));
        if current() { io.retry(retry) } else { Ok(()) }
    }
}
