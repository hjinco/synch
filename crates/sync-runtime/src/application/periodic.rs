use super::*;
use crate::scheduler::{Timer, connection::Change};
use requests::Job;
use sync_core::planner::control::time::Update;

#[derive(Clone, Copy, PartialEq)]
enum Activation {
    Start,
    Resume,
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub(super) async fn poll_files(
        &self,
        host: &impl ApplicationHost<S>,
    ) -> Result<Option<Scan>, S::Error> {
        let epoch = self.session.epoch.get();
        let watch = self.core.scheduler.watch_store();
        let version = self.core.version();
        let current =
            || self.session.current(epoch) && watch.current() && self.core.version() == version;
        if self.periodic_covers_poll(host) {
            return Ok(None);
        }
        let mut retried = false;
        loop {
            // Let already admitted scans publish their baseline before probing.
            // Never hold a local ticket while waiting on the host.
            let requests = self.core.scan_requests();
            if let Some(wait) = self.core.local_barrier() {
                wait.await;
            }
            if !current() {
                return Ok(None);
            }
            let io = watch.call(T::changed, || Ok(host.scan_io()))?;
            if !current() {
                return Ok(None);
            }
            let unchanged = self.core.scanned() && io.poll_unchanged().await;
            if !current() {
                return Ok(None);
            }
            // A concurrent full scan may have superseded this observation.
            // Verify its new snapshot so edits after its listing still count.
            let superseded = requests != self.core.scan_requests();
            if superseded && !retried {
                retried = true;
                continue;
            }
            if !superseded && unchanged {
                return Ok(None);
            }
            // Under sustained contention take a FIFO slot instead of
            // repeating metadata reads indefinitely.
            let scan = watch
                .during(T::changed, async || queue_scan(io)?.await)
                .await?;
            return Ok(Some((&scan).into()));
        }
    }

    // The host can deliver the repeating poll and one-shot sync in either
    // order. Allow a little dispatch jitter, but never move either deadline.
    fn periodic_covers_poll(&self, h: &impl ApplicationHost<S>) -> bool {
        const JITTER_MS: f64 = 250.;
        let state = &self.session;
        if !state.enabled.get() {
            return false;
        }
        let Some(now) = h.timer_now_ms() else {
            return false;
        };
        (self.core.scheduler.timers.armed(Timer::Periodic)
            && state
                .periodic_due
                .get()
                .is_some_and(|due| (due - now).abs() <= JITTER_MS))
            || (self.core.scanned()
                && state
                    .last_periodic_scan
                    .get()
                    .is_some_and(|started| (0.0..=JITTER_MS).contains(&(now - started))))
    }

    pub fn pending_periodic_change(&self, h: &impl ApplicationHost<S>) -> bool {
        h.interval_ms() > 0. && !self.periodic_busy()
    }
    pub(super) fn periodic_busy(&self) -> bool {
        self.session.periodic.get().is_some()
    }
    pub(super) async fn wait_periodic(&self) -> Result<(), S::Error> {
        if let Some(job) = self.session.periodic.get() {
            job.join().await?;
        }
        Ok(())
    }
    pub(super) fn schedule_periodic(&self, h: &impl ApplicationHost<S>) {
        let scheduler = &self.core.scheduler;
        let epoch = self.session.epoch.get();
        let delay = h.interval_ms();
        let now = h.timer_now_ms();
        if !self.session.current(epoch) {
            return;
        }
        let update = Update::periodic(
            delay,
            self.session.enabled.get(),
            scheduler.rules_pending(),
            scheduler.timers.armed(Timer::Periodic),
        );
        if update != Update::Keep {
            self.session.periodic_due.set(now.map(|now| now + delay));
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
        let _task = self.core.scheduler.session_task();
        let state = &self.session;
        let epoch = state.epoch.get();
        let periodic = h.interval_ms() > 0.;
        if !state.current(epoch) {
            return Ok(());
        }
        let was_periodic = state.enabled.replace(periodic);
        if periodic {
            state.snapshots.take();
            self.core.scheduler.timers.cancel(Timer::SnapshotRetry);
            if !state.current(epoch) {
                return Ok(());
            }
        }
        if !periodic {
            self.core.scheduler.timers.cancel(Timer::Periodic);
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
                && (self.core.scheduler.timers.armed(Timer::Periodic)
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
                self.core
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
        let epoch = self.session.epoch.get();
        if self.session.rules.updates.busy() {
            self.session.rules.updates.reserve().wait().await;
        }
        if !self.can_sync(h, epoch) {
            return Ok(());
        }
        let periodic = h.interval_ms() > 0.;
        if !self.session.current(epoch) {
            return Ok(());
        }
        if periodic {
            self.session.enabled.set(true);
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
        let state = &self.session;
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
                self.core.scheduler.timers.cancel(Timer::Periodic);
                let started = h.timer_now_ms();
                if !state.current(epoch) {
                    return Ok(());
                }
                let scan = self.scan_cycle(h, Source::Periodic).await?;
                state.last_periodic_scan.set(started);
                if self.can_sync(h, epoch)
                    && self
                        .core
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
