//! Drive the production scheduler and V3 queue without a socket. The host
//! supplies storage, network delivery, watcher events and virtual time.
use super::*;
use crate::{
    application::{driver, pull::PullStore},
    local::events::{EventGate, Outcome},
    mutation::Writer as _,
    operations::Operations,
    reconcile,
    scheduler::{self, Event, PushResult, Tick, Timer, Work as Pending, errors},
};
use std::{cell::RefCell, rc::Rc};

#[derive(Default)]
pub struct Session {
    pub coordinator: Coordinator,
    core: Operations,
    timer: Rc<RefCell<Option<Tick>>>,
}

pub enum Request {
    Push,
    Pull,
    Retry,
    LocalChange,
    CursorChanged,
    ManualSync,
    /// Start a disconnected scheduler and drive a full manual pass.
    SyncOnce,
}

impl Session {
    pub fn invalidate(&self) {
        self.core.invalidate();
    }

    pub fn scan_pending(&self) -> bool {
        !self.core.scanned()
    }

    pub fn events(&self) -> &EventGate {
        &self.core.event_gate
    }

    pub async fn scan<S: reconcile::Scan>(
        &self,
        open: impl AsyncFn() -> Result<S, S::Error>,
        changed: impl Fn(&S::Error) -> bool,
        rules: impl reconcile::ScanRules<S::Error>,
        options: reconcile::Options,
    ) -> Result<reconcile::Summary, S::Error> {
        self.core
            .reconcile(
                &self.coordinator,
                || S::Local::invalid("Rules changed during scan"),
                || S::Local::invalid("Store changed during scan"),
                || Ok((options, rules, open)),
                changed,
            )
            .await
    }

    pub fn observed(&self, outcome: &Outcome) {
        self.core.record_save(outcome);
    }

    pub fn retry_delay(&self) -> Option<f64> {
        self.timer.borrow().as_ref().map(Tick::delay)
    }

    pub async fn drain<H: Host>(
        &self,
        host: H,
        store: &impl PullStore<Error = H::Error>,
        vault: Id,
        request: Request,
        scan: impl AsyncFn() -> Result<(), H::Error>,
        wait: impl AsyncFn(f64),
    ) -> Result<(), H::Error> {
        let scheduler = &self.core.scheduler;
        let run = Run {
            session: self,
            host,
            store,
            vault,
            scan,
            error: RefCell::new(None),
        };
        // A caller may advance virtual time, but cannot invent a retry or
        // choose which work to replay. The scheduler retains the failed batch.
        if let Some(delay) = self.retry_delay() {
            wait(delay).await;
        }
        if let Some(tick) = self.timer.take() {
            if scheduler.timers.accept(tick) != Some(Timer::SyncRetry) {
                return Err(H::invalid("Unexpected simulation timer"));
            }
        } else if matches!(request, Request::Retry) {
            return Err(H::invalid("No retry scheduled"));
        }
        match request {
            Request::Retry => scheduler.retry_due(&run).await?,
            Request::LocalChange => {
                scheduler.notify_local(&run)?;
                // Only deliver a debounce callback the real scheduler armed.
                // A missing timer must leave the edit unsent.
                if let Some(tick) = self.timer.take() {
                    wait(tick.delay()).await;
                    if scheduler.timers.accept(tick) != Some(Timer::Push) {
                        return Err(H::invalid("Unexpected local change timer"));
                    }
                    scheduler.push_due(&run).await?;
                }
            }
            Request::CursorChanged => scheduler.request_pull(&run).await?,
            Request::ManualSync | Request::SyncOnce => {
                (run.scan)().await?;
                if matches!(request, Request::SyncOnce) {
                    let mut schedule = scheduler.schedule.borrow_mut();
                    schedule.start().map_err(H::invalid)?;
                    schedule.dispatch(Event::Connected);
                }
                let complete = scheduler.sync_now(&run).await?;
                if matches!(request, Request::SyncOnce) && !complete && run.error.borrow().is_none()
                {
                    return Err(H::invalid("Incomplete one-shot sync"));
                }
            }
            Request::Push | Request::Pull => {
                {
                    let mut schedule = scheduler.schedule.borrow_mut();
                    schedule.start().map_err(H::invalid)?;
                    schedule.dispatch(Event::Connected);
                    schedule.queue(if matches!(request, Request::Push) {
                        Pending::Push
                    } else {
                        Pending::Pull
                    });
                }
                scheduler.run_scheduled(&run).await?;
            }
        }
        // Scheduled drains report ordinary failures through the host. Tests
        // must still see them, even if the scheduler has queued another try.
        match run.error.into_inner() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

enum Transfer {
    Push(Vec<String>),
    Pull,
    Recover(Vec<String>),
}

struct Run<'a, H: Host, S, F> {
    session: &'a Session,
    host: H,
    store: &'a S,
    vault: Id,
    scan: F,
    error: RefCell<Option<H::Error>>,
}

impl<H: Host, S, F> scheduler::Clock for Run<'_, H, S, F> {
    fn schedule(&self, tick: Tick) -> scheduler::CancelTimer {
        let timer = self.session.timer.clone();
        assert!(timer.replace(Some(tick)).is_none());
        Box::new(move || {
            timer.take();
        })
    }
}

impl<H: Host, S, F> scheduler::Control for Run<'_, H, S, F> {
    type Error = H::Error;
    fn scheduled(&self, _: bool) -> Result<(), H::Error> {
        Ok(())
    }
    fn idle(&self) -> Result<(), H::Error> {
        Ok(())
    }
    fn polling(&self) -> bool {
        false
    }
    fn ready_to_poll(&self) -> bool {
        false
    }
    fn changed(&self) {
        unreachable!("polling disabled")
    }
    fn scan_error(&self, _: H::Error) {
        unreachable!("polling disabled")
    }
}

impl<H: Host, S, F> errors::FailureHost<H::Error> for Run<'_, H, S, F> {
    fn classify(&self, error: &H::Error) -> Result<Option<errors::Kind>, H::Error> {
        Ok(errors::ErrorFacts {
            code: H::server_code(error),
            ..Default::default()
        }
        .classify())
    }
    fn stop_active(&self) -> Result<bool, H::Error> {
        self.session.core.scheduler.stop_sync();
        Ok(true)
    }
    fn surface(&self, error: &H::Error) -> Result<(), H::Error> {
        self.error.replace(Some(error.clone()));
        Ok(())
    }
    fn stopped(&self, reason: errors::Stopped<'_, H::Error>) -> Result<(), H::Error> {
        self.error.replace(Some(match reason {
            errors::Stopped::Error(_, e) => e.clone(),
            errors::Stopped::Quota => H::invalid("Storage quota exceeded"),
        }));
        Ok(())
    }
    fn unavailable(&self, _: &H::Error) -> Result<(), H::Error> {
        Ok(())
    }
}

impl<H, S, F> Run<'_, H, S, F>
where
    H: Host,
    S: PullStore<Error = H::Error>,
    F: AsyncFn() -> Result<(), H::Error>,
{
    async fn transfer(&self, work: Transfer) -> Result<PushResult, H::Error> {
        let session = self.session;
        session
            .core
            .ensure_scanned(|| H::invalid("Rules changed during transfer"), &self.scan)
            .await?;
        let schedule = &session.core.scheduler.schedule;
        let generation = schedule.borrow().status().generation;
        let scheduled = !matches!(work, Transfer::Recover(_));
        let queue = queue::Queue {
            read_only: false,
            schedule: scheduled.then_some(schedule),
            events: session.events(),
            blocks: Blocks {
                batches: scheduled.then(Default::default),
                grant: None,
                note_queued: None,
                generation: self.host.stages().and_then(StageQueue::generation),
                pipeline: None,
                host: self.host.clone(),
                vault: self.vault,
                version: crate::VAULT_KEY_VERSION,
                tables: self.store.tables(),
                rejections: self.store,
                coordinator: &session.coordinator,
            },
            store: self.store,
            selection: session
                .core
                .selection
                .begin(Some((generation, session.core.version()))),
            check: &|| Ok(()),
            report: &|_| Ok(()),
        };
        match work {
            Transfer::Push(priority) => {
                return queue
                    .push_with_scan(
                        priority,
                        || schedule.borrow().should_yield_push(generation),
                        &self.scan,
                    )
                    .await;
            }
            Transfer::Pull => queue.pull_with_scan(None, &self.scan).await?,
            Transfer::Recover(ids) => queue.pull_with_scan(Some(ids), &self.scan).await?,
        }
        Ok(PushResult::default())
    }
}

impl<H, S, F> scheduler::Driver for Run<'_, H, S, F>
where
    H: Host,
    S: PullStore<Error = H::Error>,
    F: AsyncFn() -> Result<(), H::Error>,
{
    type Session = ();
    async fn connect(&self) -> Result<Option<()>, H::Error> {
        Ok(Some(()))
    }
    async fn pull(&self, _: &()) -> Result<(), H::Error> {
        Box::pin(self.transfer(Transfer::Pull)).await.map(drop)
    }
    async fn push(&self, _: &(), _: u64, priority: Vec<String>) -> Result<PushResult, H::Error> {
        Box::pin(self.transfer(Transfer::Push(priority))).await
    }
    async fn recover(&self, _: &(), ids: Vec<String>) -> Result<(), H::Error> {
        Box::pin(self.transfer(Transfer::Recover(ids)))
            .await
            .map(drop)
    }
    async fn base(&self, _: &(), id: &str) -> Result<Option<u64>, H::Error> {
        driver::pending_base(self.store, id).await
    }
    async fn deferred(&self, _: &(), id: &str) -> Result<bool, H::Error> {
        driver::deferred(self.store, id, H::invalid).await
    }
    async fn quota(&self) -> Result<(), H::Error> {
        Ok(())
    }
    fn stale(&self) -> H::Error {
        H::invalid("Unresolved stale revision")
    }
}

impl<H, S, F> scheduler::Runtime for Run<'_, H, S, F>
where
    H: Host,
    S: PullStore<Error = H::Error>,
    F: AsyncFn() -> Result<(), H::Error>,
{
    fn retry(&self, _: scheduler::Retry) -> Result<(), H::Error> {
        Ok(())
    }
}
