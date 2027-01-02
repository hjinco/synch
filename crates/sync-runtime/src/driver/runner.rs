use super::{Clock, Command, Driver, Input, Schedule, Timer, Work, drain, lifecycle};
use crate::driver::Scheduler;
use sync_core::planner::control::{Drain as DrainMode, Notice, time::Update};

#[allow(async_fn_in_trait)]
pub trait Control: Clock {
    #[cfg(feature = "test-support")]
    fn planned_turn(&self, _turn: super::trace::Turn<'_>) {}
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
    fn retry(&self, retry: super::Retry) -> Result<(), Self::Error>;
    fn polling(&self) -> bool;
    fn needs_fresh_listing(&self) -> bool {
        self.polling()
    }
    fn ready_to_poll(&self) -> bool;
    fn changed(&self);
    fn scan_error(&self, error: Self::Error);
}

impl Scheduler {
    fn gates(&self) -> sync_core::planner::control::time::Gates {
        sync_core::planner::control::time::Gates {
            local: self.local.busy(),
            ..self.timers.gates()
        }
    }

    pub(crate) fn scanned(&self, scan: lifecycle::Changes) {
        self.schedule
            .borrow_mut()
            .observe(Input::ScanCompleted(scan));
    }

    pub(crate) fn after_scan(
        &self,
        scan: sync_core::planner::control::scan::Scan,
        deferred: bool,
    ) -> bool {
        self.schedule
            .borrow()
            .engine
            .after_scan(scan, deferred, self.gates())
    }

    pub(crate) fn recheck(
        &self,
        periodic: bool,
        busy: bool,
    ) -> sync_core::planner::control::scan::Recheck {
        self.schedule
            .borrow()
            .engine
            .recheck(periodic, busy, self.gates())
    }

    fn pending_work(&self) -> bool {
        let s = self.schedule.borrow();
        s.engine.pending().any()
    }
    pub fn sync_busy(&self) -> bool {
        self.drains.busy()
    }
    pub fn refresh_polling(&self, io: &impl Control) {
        let run = self.schedule.borrow().engine.generation();
        let active = self.active();
        let enabled = active && io.polling();
        if active && !self.schedule.borrow().is_current(run) {
            return;
        }
        self.timers
            .apply(io, Update::polling(enabled, self.timers.armed(Timer::Poll)));
    }
    pub fn stop_sync(&self) {
        self.schedule.borrow_mut().stop();
        self.timers.cancel_all();
    }
    pub async fn poll_sources<I: Control>(
        &self,
        io: &I,
        scan: impl AsyncFnOnce() -> Result<Option<lifecycle::Changes>, I::Error>,
    ) {
        let run = self.schedule.borrow().engine.generation();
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
        self.notify_after(io, 0.)
    }

    pub(crate) fn notify_after<I: Control>(&self, io: &I, elapsed_ms: f64) -> Result<(), I::Error> {
        if self.schedule.borrow().disposed() {
            return Ok(());
        }
        // Report edits even while stopped. The callback can switch vaults.
        let current = self.transfer_current(self.schedule.borrow().engine.generation());
        io.local_queued()?;
        if !current() {
            return Ok(());
        }
        let deferred = Schedule::deferred(&self.schedule, io);
        if !current() {
            return Ok(());
        }
        let command = self
            .schedule
            .borrow_mut()
            .observe(Input::LocalChanged { deferred });
        match command {
            Command::Scheduled => io.scheduled(true)?,
            Command::Debounce => {
                io.scheduled(false)?;
                if current() {
                    let delay = io.debounce();
                    if current() {
                        // A recorded note has already spent part of the quiet
                        // interval in the watcher, local queue and disk I/O.
                        // Keep a full delay for bursts and outstanding work.
                        let isolated = elapsed_ms.is_finite()
                            && elapsed_ms > 0.
                            && !self.local.has_followers()
                            && self.schedule.borrow().engine.complete(self.timers.gates());
                        let remaining = (Update::DEBOUNCE_MS - elapsed_ms).max(0.);
                        let update = Update::debounce(delay.or(isolated.then_some(remaining)));
                        self.timers.apply(io, update);
                    }
                }
            }
            Command::Wait => (),
            _ => unreachable!("unexpected local command"),
        }
        Ok(())
    }
    pub fn flush_push<I: Control>(&self, io: &I) -> Result<(), I::Error> {
        let current = self.transfer_current(self.schedule.borrow().engine.generation());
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
    pub async fn request_pull<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        let command = self.schedule.borrow_mut().observe(Input::RemoteChanged);
        self.respond(io, command).await
    }
    pub fn scheduled<I: Control>(&self, io: &I) -> Result<(), I::Error> {
        io.scheduled(Schedule::deferred(&self.schedule, io))
    }
    pub async fn connected<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        let command = self
            .schedule
            .borrow_mut()
            .observe(Input::Ready(self.gates()));
        self.respond(io, command).await
    }
    pub(crate) fn timer_fired(&self, timer: Timer) -> Command {
        self.schedule.borrow_mut().observe(Input::TimerFired(timer))
    }
    pub(crate) async fn respond<I: Driver>(
        &self,
        io: &I,
        command: Command,
    ) -> Result<(), I::Error> {
        let current = self.transfer_current(self.schedule.borrow().engine.generation());
        match command {
            Command::Wait => Ok(()),
            Command::AwaitLocal => self.after_local(io, &current).await,
            Command::Idle => io.idle(),
            Command::Scheduled => io.scheduled(true),
            Command::Run(notice) => {
                match notice {
                    Notice::Scheduled => self.scheduled(io)?,
                    Notice::Retrying => io.scheduled(false)?,
                    Notice::Silent => (),
                }
                if current() {
                    self.run_scheduled(io).await?;
                }
                Ok(())
            }
            _ => unreachable!("unexpected transfer command"),
        }
    }

    #[cfg(test)]
    pub async fn push_due<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        self.respond(io, self.timer_fired(Timer::Push)).await
    }
    #[cfg(test)]
    pub async fn retry_due<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        self.respond(io, self.timer_fired(Timer::SyncRetry)).await
    }
    pub async fn sync_now<I: Driver>(&self, io: &I) -> Result<bool, I::Error> {
        self.sync_after_scan(io, DrainMode::Immediate).await
    }

    pub(crate) async fn sync_after_scan<I: Driver>(
        &self,
        io: &I,
        mode: DrainMode,
    ) -> Result<bool, I::Error> {
        let run = self.schedule.borrow().engine.generation();
        let current = self.transfer_current(run);
        if !current() {
            return Ok(false);
        }
        self.timers.set(io, Timer::Push, None);
        if !current() {
            return Ok(false);
        }
        io.scheduled(false)?;
        if !current() {
            return Ok(false);
        }
        self.schedule.borrow_mut().queue(Work::Both);
        self.run_sync(io, mode).await?;
        Ok(current() && self.schedule.borrow().engine.transferred(self.gates()))
    }

    pub(crate) async fn run_scheduled<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        self.run_sync(io, DrainMode::Scheduled).await
    }

    // Reserve before calling the host. A restarted generation waits for the
    // previous socket's last write, then checks its own work and retry gates.
    async fn run_sync<I: Driver>(&self, io: &I, mode: DrainMode) -> Result<(), I::Error> {
        let run = self.schedule.borrow().engine.generation();
        let current = self.transfer_current(run);
        let mut await_local = false;
        self.drains
            .submit(|| async {
                if !current()
                    || !self
                        .schedule
                        .borrow()
                        .engine
                        .may_drain(run, mode, self.gates(), false)
                {
                    return Ok(());
                }
                // Reading policy can synchronously replace the store or arm a
                // retry. Revalidate every input before reserving the first turn.
                let deferred =
                    mode == DrainMode::Scheduled && Schedule::deferred(&self.schedule, io);
                if !current()
                    || !self
                        .schedule
                        .borrow()
                        .engine
                        .may_drain(run, mode, self.gates(), deferred)
                {
                    return Ok(());
                }
                while current() {
                    drain(self, run, io).await?;
                    if !current() {
                        return Ok(());
                    }
                    let gates = self.gates();
                    let deferred = !gates.retry
                        && !gates.reconnect
                        && self.pending_work()
                        && Schedule::deferred(&self.schedule, io);
                    if !current() {
                        return Ok(());
                    }
                    let next =
                        self.schedule
                            .borrow_mut()
                            .engine
                            .settle(run, self.gates(), deferred);
                    match next {
                        super::Settled::Continue => (),
                        super::Settled::AwaitLocal => {
                            await_local = true;
                            return Ok(());
                        }
                        super::Settled::Pending => return io.scheduled(true),
                        super::Settled::Idle => return io.idle(),
                        super::Settled::Done => return Ok(()),
                    }
                }
                Ok(())
            })
            .await?;
        if await_local {
            self.after_local(io, &current).await?;
        }
        Ok(())
    }

    // Never hold the drain while waiting for watchers. Ignored echoes do
    // not request a transfer, so re-evaluate after each admitted operation.
    async fn after_local<I: Driver>(
        &self,
        io: &I,
        current: impl Fn() -> bool,
    ) -> Result<(), I::Error> {
        while current() && !self.drains.busy() {
            let command = self
                .schedule
                .borrow_mut()
                .observe(Input::Ready(self.gates()));
            match command {
                Command::AwaitLocal => self.local.progress().await,
                Command::Idle => return io.idle(),
                Command::Scheduled => return io.scheduled(true),
                _ => break,
            }
        }
        Ok(())
    }
    pub async fn flush_and_wait<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        // A pending vault event can arm the push timer while recording its mutation.
        self.local.reserve().wait().await;
        self.flush_push(io)?;
        self.wait_sync(io).await
    }

    pub async fn wait_sync<I: Driver>(&self, io: &I) -> Result<(), I::Error> {
        self.run_scheduled(io).await?;
        self.drains.reserve().wait().await;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
