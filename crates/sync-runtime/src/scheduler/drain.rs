use super::*;
use crate::push::service::Stale;
use std::{cell::RefCell, rc::Rc};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pushed {
    pub has_more: bool,
    pub should_pull_after_push: bool,
    pub stop_reason: Option<StopReason>,
    #[serde(default)]
    pub stale_mutations: Vec<Stale>,
}

#[allow(async_fn_in_trait)]
pub trait Driver {
    type Error;
    async fn connect(&self) -> Result<bool, Self::Error>;
    async fn pull(&self) -> Result<(), Self::Error>;
    async fn push(&self, priority: Vec<String>) -> Result<Pushed, Self::Error>;
    async fn quota(&self) -> Result<(), Self::Error>;
    async fn base(&self, id: &str) -> Result<Option<u64>, Self::Error>;
    async fn deferred(&self, id: &str) -> Result<bool, Self::Error>;
    async fn recover(&self, ids: Vec<String>) -> Result<bool, Self::Error>;
    fn stale(&self) -> Self::Error;
    fn reset(&self) -> Result<(), Self::Error>;
}

async fn unresolved<D: Driver>(io: &D, stale: &[Stale]) -> Result<Vec<String>, D::Error> {
    let mut ids = vec![];
    for item in stale {
        if io
            .base(&item.entry_id)
            .await?
            .is_some_and(|base| base <= item.base_revision)
            && !io.deferred(&item.entry_id).await?
        {
            ids.push(item.entry_id.clone());
        }
    }
    Ok(ids)
}

async fn recover<D: Driver>(
    io: &D,
    current: impl Fn() -> bool,
    stale: &[Stale],
) -> Result<(), D::Error> {
    let ids = unresolved(io, stale).await?;
    if !current() || ids.is_empty() {
        return Ok(());
    }
    if !io.recover(ids).await? {
        return if current() { Err(io.stale()) } else { Ok(()) };
    }
    if !current() {
        return Ok(());
    }
    let remaining = unresolved(io, stale).await?;
    if current() && !remaining.is_empty() {
        return Err(io.stale());
    }
    Ok(())
}

// Never borrow the schedule across a host call. A notification can enqueue
// more work or stop and restart the runtime while this generation is waiting.
async fn batches<D: Driver>(
    schedule: Rc<RefCell<Schedule>>,
    run: u64,
    io: &D,
    mut action: Option<Action>,
) -> Result<bool, D::Error> {
    let current = || schedule.borrow().is_current(run);
    while action.is_some() && current() {
        let connected = io.connect().await?;
        if !current() {
            return Ok(true);
        }
        if !connected {
            schedule.borrow_mut().requeue(None);
            return Ok(false);
        }
        let mut stale = vec![];
        while let Some(next) = action {
            let completed = match next {
                Action::Pull => {
                    io.pull().await?;
                    Completed::Pull
                }
                Action::Push { priority_entry_ids } => {
                    let result = io.push(priority_entry_ids).await?;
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
                    io.quota().await?;
                    return Ok(true);
                }
            };
            action = schedule.borrow_mut().advance_batch(run, completed);
        }
        if !current() {
            return Ok(true);
        }
        if !stale.is_empty() {
            recover(io, current, &stale).await?;
        }
        if !current() {
            return Ok(true);
        }
        schedule.borrow_mut().reset_retry();
        io.reset()?;
        action = schedule.borrow_mut().begin_batch(run);
    }
    Ok(true)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryState {
    pub reconnecting: bool,
    pub retrying: bool,
    pub deferred: bool,
    pub base_ms: f64,
    pub max_ms: f64,
}

pub trait Runtime: Driver {
    fn terminal(&self, error: &Self::Error) -> Result<bool, Self::Error>;
    fn priority(&self, error: &Self::Error) -> Result<Option<Vec<String>>, Self::Error>;
    fn report(&self, error: &Self::Error) -> Result<(), Self::Error>;
    fn retry_state(&self) -> Result<RetryState, Self::Error>;
    fn retry(&self, retry: Option<Retry>) -> Result<(), Self::Error>;
}

pub fn drain<D: Runtime>(
    schedule: Rc<RefCell<Schedule>>,
    run: u64,
    io: D,
) -> impl Future<Output = Result<(), D::Error>> {
    // Claim synchronously. A pull queued before the first poll must still
    // interrupt a push and run in the next batch.
    let first = schedule.borrow_mut().begin_batch(run);
    async move {
        let work = batches(schedule.clone(), run, &io, first);
        let current = || schedule.borrow().is_current(run);
        let disconnected = match work.await {
            Ok(true) => return Ok(()),
            Ok(false) => true,
            Err(error) => {
                if !current() || io.terminal(&error)? {
                    return Ok(());
                }
                let priority = io.priority(&error)?;
                if !current() {
                    return Ok(());
                }
                schedule.borrow_mut().requeue(priority);
                io.report(&error)?;
                false
            }
        };
        if !current() {
            return Ok(());
        }
        let state = io.retry_state()?;
        if !current() || state.retrying || (disconnected && state.reconnecting) {
            return Ok(());
        }
        let retry = (!state.deferred).then(|| {
            schedule
                .borrow_mut()
                .next_retry(state.base_ms, state.max_ms)
        });
        io.retry(retry)
    }
}
