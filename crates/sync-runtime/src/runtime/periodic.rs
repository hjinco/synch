//! Coalesce timer, manual and startup requests without losing their scan or transfer.
use super::{ApplicationHost, Event, Source, SyncRuntime, requests::Job};
use crate::{
    SessionStore,
    driver::{
        Command, Tick, Timer,
        connection::{Change, Socket},
    },
    execution::OnDrop,
    session::{ScanHost, queue_scan_for},
};
use sync_core::planner::control::{
    scan::{AfterProbe, Poll, Scan, TransferRequest},
    time::{Update, periodic_covers_poll},
};

#[derive(Clone, Copy, PartialEq)]
enum Activation {
    Start,
    Resume,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn tick<H: ApplicationHost<S>>(&self, host: &H, tick: Tick) -> Result<(), S::Error> {
        let Some(timer) = self.session.scheduler.timers.accept(tick) else {
            return Ok(());
        };
        let scheduler = &self.session.scheduler;
        match scheduler.timer_fired(timer) {
            Command::Periodic => {
                self.periodic_cycle(host, TransferRequest::AUTOMATIC)
                    .await?
            }
            Command::RetrySnapshots => self.retry_snapshots(host).await?,
            Command::Reconnect => self.links.ensure(scheduler, host).await?,
            Command::Poll => {
                scheduler
                    .track_session(
                        scheduler.poll_sources(host, async || self.poll_files(host).await),
                    )
                    .await
            }
            command => scheduler.respond(host, command).await?,
        }
        Ok(())
    }

    pub(super) async fn poll_files(
        &self,
        host: &impl ApplicationHost<S>,
    ) -> Result<Option<Scan>, S::Error> {
        let epoch = self.cycles.epoch.get();
        let watch = self.session.scheduler.watch_store();
        let version = self.session.version();
        let current =
            || self.cycles.current(epoch) && watch.current() && self.session.version() == version;
        if self.cycles.enabled.get()
            && let Some(now) = host.timer_now_ms()
            && periodic_covers_poll(
                now,
                self.cycles
                    .periodic_due
                    .get()
                    .filter(|_| self.session.scheduler.timers.armed(Timer::Periodic)),
                self.cycles
                    .last_periodic_scan
                    .get()
                    .filter(|_| self.session.scanned()),
            )
        {
            return Ok(None);
        }
        let mut poll = Poll::default();
        loop {
            // Let already admitted scans publish their baseline before probing.
            // Never hold a local ticket while waiting on the host.
            let requests = self.session.scan_requests();
            if let Some(wait) = self.session.local_barrier() {
                wait.await;
            }
            if !current() {
                return Ok(None);
            }
            let io = watch.call(T::changed, || Ok(host.scan_io()))?;
            if !current() {
                return Ok(None);
            }
            let unchanged = self.session.scanned() && io.poll_unchanged().await;
            if !current() {
                return Ok(None);
            }
            match poll.observed(requests != self.session.scan_requests(), unchanged) {
                AfterProbe::Retry => continue,
                AfterProbe::Unchanged => return Ok(None),
                AfterProbe::Scan => {}
            }
            let scan = watch
                .during(T::changed, async || {
                    queue_scan_for(io, sync_trace::evidence::Trigger::Poll)?.await
                })
                .await?;
            return Ok(Some((&scan).into()));
        }
    }

    pub fn pending_periodic_change(&self, h: &impl ApplicationHost<S>) -> bool {
        h.interval_ms() > 0. && !self.periodic_busy()
    }
    pub(super) fn periodic_busy(&self) -> bool {
        self.cycles.periodic.get().is_some()
    }
    pub(super) async fn wait_periodic(&self) -> Result<(), S::Error> {
        if let Some(job) = self.cycles.periodic.get() {
            job.join().await?;
        }
        Ok(())
    }
    pub(super) fn schedule_periodic(&self, h: &impl ApplicationHost<S>) {
        let scheduler = &self.session.scheduler;
        let epoch = self.cycles.epoch.get();
        let delay = h.interval_ms();
        let now = h.timer_now_ms();
        if !self.cycles.current(epoch) {
            return;
        }
        let update = Update::periodic(
            delay,
            self.cycles.enabled.get(),
            scheduler.rules_pending(),
            scheduler.timers.armed(Timer::Periodic),
        );
        if update != Update::Keep {
            self.cycles.periodic_due.set(now.map(|now| now + delay));
            scheduler.timers.apply(h, update);
        }
    }
    pub async fn start_auto_sync(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        self.activate(h, Activation::Start).await
    }
    pub async fn resume_auto_sync(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        self.activate(h, Activation::Resume).await
    }
    async fn activate(
        &self,
        h: &impl ApplicationHost<S>,
        activation: Activation,
    ) -> Result<(), S::Error> {
        let resume = activation == Activation::Resume;
        let _task = self.session.scheduler.session_task();
        let state = &self.cycles;
        let epoch = state.epoch.get();
        let periodic = h.interval_ms() > 0.;
        if !state.current(epoch) {
            return Ok(());
        }
        let was_periodic = state.enabled.replace(periodic);
        if periodic {
            state.snapshots.take();
            self.session.scheduler.timers.cancel(Timer::SnapshotRetry);
            if !state.current(epoch) {
                return Ok(());
            }
        }
        if !periodic {
            self.session.scheduler.timers.cancel(Timer::Periodic);
            self.wait_periodic().await?;
            if !state.current(epoch) {
                return Ok(());
            }
            if !resume {
                let transfer = if was_periodic {
                    TransferRequest::START_AND_SYNC
                } else {
                    TransferRequest::START
                };
                return self.realtime(h, transfer, Source::Startup).await.map(drop);
            }
        }
        let result = async {
            self.links.change(h, Change::Storage(true))?;
            if !state.current(epoch) {
                return Ok(());
            }
            if periodic
                && resume
                && (self.session.scheduler.timers.armed(Timer::Periodic)
                    || state.periodic.get().is_some_and(|j| j.epoch == epoch))
            {
                return Ok(());
            }
            // An active run may still need its first handshake on a new
            // attachment. Resume it once, preserving any delay it arms.
            if resume && self.active() {
                if !self.can_sync(h, epoch) {
                    return Ok(());
                }
                self.resume(h).await?;
            } else {
                self.start(h).await?;
            }
            if !self.can_sync(h, epoch) {
                return Ok(());
            }
            if periodic && state.enabled.get() {
                self.periodic_cycle(h, TransferRequest::AUTOMATIC).await?;
            } else if !periodic && was_periodic {
                self.session
                    .scheduler
                    .sync_after_scan(h, TransferRequest::AUTOMATIC.mode())
                    .await?;
            }
            Ok(())
        }
        .await;
        if let Err(e) = result
            && state.current(epoch)
        {
            h.failure(
                e,
                if resume {
                    "auto_sync_resume"
                } else {
                    "auto_sync_initialization"
                },
            )
            .await?;
        }
        Ok(())
    }
    pub async fn sync_now(&self, h: &impl ApplicationHost<S>) -> Result<(), S::Error> {
        let epoch = self.cycles.epoch.get();
        if self.cycles.rules.updates.busy() {
            self.cycles.rules.updates.reserve().wait().await;
        }
        if !self.can_sync(h, epoch) {
            return Ok(());
        }
        let periodic = h.interval_ms() > 0.;
        if !self.cycles.current(epoch) {
            return Ok(());
        }
        if periodic {
            self.cycles.enabled.set(true);
            self.periodic_cycle(h, TransferRequest::SYNC_NOW).await
        } else {
            self.sync_snapshots(h, Source::Manual).await
        }
    }
    pub(super) async fn periodic_cycle(
        &self,
        h: &impl ApplicationHost<S>,
        request: TransferRequest,
    ) -> Result<(), S::Error> {
        let state = &self.cycles;
        let epoch = state.epoch.get();
        while let Some(previous) = state.periodic.get() {
            if previous.epoch == epoch {
                previous.request(request);
                return previous.join().await;
            }
            let _ = previous.join().await;
            if !state.current(epoch) || !state.enabled.get() {
                return Ok(());
            }
        }
        let job = Job::new(epoch, h);
        job.request(request);
        state.periodic.set(&job);
        let _finish = OnDrop(|| {
            state.periodic.remove(&job);
            if state.current(epoch) {
                self.schedule_periodic(h);
            }
        });
        job.run(async {
            let result = async {
                // Cancellation can synchronously request a manual sync. Make
                // the owner joinable before calling into the host.
                self.session.scheduler.timers.cancel(Timer::Periodic);
                let started = h.timer_now_ms();
                if !state.current(epoch) {
                    return Ok(());
                }
                let scan = self.scan_cycle(h, Source::Periodic).await?;
                state.last_periodic_scan.set(started);
                if self.can_sync(h, epoch)
                    && self
                        .session
                        .scheduler
                        .sync_after_scan(h, job.transfer.get().mode())
                        .await?
                    && state.current(epoch)
                    && self.scan_complete(&scan)
                {
                    h.report(Event::SyncCompleted {
                        source: Source::Periodic,
                    })?;
                }
                Ok(())
            }
            .await;
            if let Err(e) = result
                && state.current(epoch)
                && state.enabled.get()
            {
                h.failure(e, "auto_sync").await?;
            }
            Ok(())
        })
        .await
    }
}
