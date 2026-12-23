use super::{Clock, Runtime, Schedule, Timer, Work, drain, lifecycle};
use crate::scheduler::Scheduler;

#[allow(async_fn_in_trait)]
pub trait Control: Clock {
    type Error;
    fn debounce(&self) -> Option<f64> {
        None
    }
    fn delays(&self) -> (Option<f64>, Option<f64>) {
        (None, None)
    }
    fn local_queued(&self) -> Result<(), Self::Error> {
        Ok(())
    }
    fn interval_ms(&self) -> f64 {
        0.
    }
    fn defer(&self) -> bool {
        false
    }
    fn scheduled(&self, deferred: bool) -> Result<(), Self::Error>;
    fn idle(&self) -> Result<(), Self::Error>;
    fn polling(&self) -> bool;
    fn ready_to_poll(&self) -> bool;
    fn changed(&self);
    fn scan_error(&self, error: Self::Error);
}

enum DrainMode {
    Scheduled,
    Immediate,
}

impl Scheduler {
    fn pending_work(&self) -> bool {
        let s = self.schedule.borrow();
        s.pending.pull || s.pending.push
    }
    pub fn sync_busy(&self) -> bool {
        self.drains.busy()
    }
    pub fn refresh_polling(&self, io: &impl Control) {
        let active = self.schedule.borrow().active();
        let enabled = active && io.polling() && self.schedule.borrow().active();
        if enabled != self.timers.armed(Timer::Poll) {
            self.timers.set(io, Timer::Poll, enabled.then_some(60_000.));
        }
    }
    pub fn stop_sync(&self) {
        self.schedule.borrow_mut().stop();
        self.timers.cancel_all();
    }
    pub async fn poll_sources<I: Control>(
        &self,
        io: &I,
        scan: impl AsyncFnOnce() -> Result<lifecycle::Changes, I::Error>,
    ) {
        let run = self.schedule.borrow().generation;
        let current = self.transfer_current(run);
        if !current() || !io.polling() || !io.ready_to_poll() || !current() {
            return;
        }
        let result = lifecycle::poll(&self.schedule, run, scan).await;
        if !current() {
            return;
        }
        match result {
            Ok(true) => io.changed(),
            Ok(false) => (),
            Err(error) => io.scan_error(error),
        }
    }
    pub fn notify_local<I: Control>(&self, io: &I) -> Result<(), I::Error> {
        if self.schedule.borrow().disposed() {
            return Ok(());
        }
        // Report edits even while stopped. The callback can switch vaults.
        let current = self.transfer_current(self.schedule.borrow().generation);
        io.local_queued()?;
        if !current() {
            return Ok(());
        }
        let deferred = Schedule::deferred(&self.schedule, io);
        if !current() {
            return Ok(());
        }
        if deferred {
            self.schedule.borrow_mut().queue(Work::Push);
        }
        io.scheduled(deferred)?;
        if !deferred && current() {
            let delay = io.debounce().unwrap_or(100.);
            if current() {
                self.timers.set(io, Timer::Push, Some(delay));
            }
        }
        Ok(())
    }
    pub fn flush_push<I: Control>(&self, io: &I) -> Result<(), I::Error> {
        let current = self.transfer_current(self.schedule.borrow().generation);
        if current() && self.timers.armed(Timer::Push) {
            self.timers.set(io, Timer::Push, None);
            if !current() {
                return Ok(());
            }
            self.schedule.borrow_mut().queue(Work::Push);
            io.scheduled(false)?;
        }
        Ok(())
    }
    pub async fn request_pull<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        if !self.schedule.borrow().active() {
            return Ok(());
        }
        self.schedule.borrow_mut().queue(Work::Pull);
        self.scheduled(io)?;
        self.run_scheduled(io).await
    }
    pub fn scheduled<I: Control>(&self, io: &I) -> Result<(), I::Error> {
        io.scheduled(Schedule::deferred(&self.schedule, io))
    }
    pub async fn connected<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        if self.pending_work() {
            self.run_scheduled(io).await
        } else if self.schedule.borrow().status().live_and_idle && !self.timers.armed(Timer::Push) {
            io.idle()
        } else {
            Ok(())
        }
    }
    pub async fn push_due<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        if !self.schedule.borrow().active() {
            return Ok(());
        }
        self.schedule.borrow_mut().queue(Work::Push);
        self.run_scheduled(io).await
    }
    pub async fn retry_due<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        if self.schedule.borrow().active() && self.pending_work() {
            io.scheduled(false)?;
            self.run_scheduled(io).await?;
        }
        Ok(())
    }
    pub async fn sync_now<I: Runtime>(&self, io: &I) -> Result<bool, I::Error> {
        let run = self.schedule.borrow().generation;
        let current = self.transfer_current(run);
        if !current() {
            return Ok(false);
        }
        self.timers.set(io, Timer::Push, None);
        io.scheduled(false)?;
        if !current() {
            return Ok(false);
        }
        self.schedule.borrow_mut().queue(Work::Both);
        self.run_sync(io, DrainMode::Immediate).await?;
        Ok(current()
            && !self.schedule.borrow().claims_pending
            && !self.pending_work()
            && !self.timers.armed(Timer::SyncRetry)
            && !self.timers.armed(Timer::Reconnect))
    }

    pub(crate) async fn run_scheduled<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        self.run_sync(io, DrainMode::Scheduled).await
    }

    // Reserve before calling the host. A restarted generation waits for the
    // previous socket's last write, then checks its own work and retry gates.
    async fn run_sync<I: Runtime>(&self, io: &I, mode: DrainMode) -> Result<(), I::Error> {
        let run = self.schedule.borrow().generation;
        let current = self.transfer_current(run);
        self.drains
            .submit(|| async {
                if !current()
                    || !self.pending_work()
                    || (matches!(mode, DrainMode::Scheduled)
                        && (self.timers.armed(Timer::SyncRetry)
                            || Schedule::deferred(&self.schedule, io)))
                {
                    return Ok(());
                }
                while current() {
                    drain(self, run, io).await?;
                    if !current() {
                        return Ok(());
                    }
                    let retry = self.timers.armed(Timer::SyncRetry);
                    let blocked = self.timers.armed(Timer::Reconnect)
                        || (!retry
                            && self.pending_work()
                            && Schedule::deferred(&self.schedule, io));
                    let debounce = self.timers.armed(Timer::Push);
                    if !current() {
                        return Ok(());
                    }
                    let next = self
                        .schedule
                        .borrow_mut()
                        .settle(run, retry, blocked, debounce);
                    match next {
                        super::Settled::Continue => (),
                        super::Settled::Idle => return io.idle(),
                        super::Settled::Done => return Ok(()),
                    }
                }
                Ok(())
            })
            .await
    }
    pub async fn flush_and_wait<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        // A pending vault event can arm the push timer while recording its mutation.
        self.local.reserve().wait().await;
        self.flush_push(io)?;
        self.wait_sync(io).await
    }

    pub async fn wait_sync<I: Runtime>(&self, io: &I) -> Result<(), I::Error> {
        self.run_scheduled(io).await?;
        self.drains.reserve().wait().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
