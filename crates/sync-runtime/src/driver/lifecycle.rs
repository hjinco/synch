use super::{Command, Connection, Event, Input, Schedule, Work};
use std::{cell::RefCell, rc::Rc};

impl Schedule {
    pub fn disposed(&self) -> bool {
        self.engine.connection() == Connection::Disposed
    }

    pub fn check_open(&self) -> Result<(), &'static str> {
        if self.disposed() {
            Err("Sync runtime is disposed.")
        } else {
            Ok(())
        }
    }

    pub(crate) fn read_only(&self) -> bool {
        self.engine.connection() == Connection::ReadOnly
    }

    /// History borrows a live loop or opens an isolated socket while stopped.
    pub fn shared_session(&self) -> Result<bool, &'static str> {
        self.check_open()?;
        if self.read_only() {
            return Err("Sync cannot open another session while a pull-only session is running.");
        }
        Ok(self.active())
    }

    pub fn start(&mut self) -> Result<bool, &'static str> {
        if self.shared_session()? {
            return Ok(false);
        }
        Ok(self.engine.start())
    }

    pub(crate) fn needs_handshake(&self) -> bool {
        self.engine.connection() == Connection::Starting
    }

    pub fn stop(&mut self) {
        self.engine.stop();
        self.detach_transfers();
    }

    pub(super) fn reset_transfers(&mut self) {
        self.engine.replace_store();
        self.detach_transfers();
    }

    fn detach_transfers(&mut self) {
        self.consecutive_changes = 0;
        self.interrupt_push();
        self.save_signal = Default::default();
    }

    pub fn dispose(&mut self) {
        self.stop();
        self.engine.dispose();
    }

    fn begin_read_only(&mut self, in_flight: bool) -> Result<(), &'static str> {
        if self.shared_session()? || in_flight {
            return Err(
                "Pull-only sync requires the auto-sync loop and all in-flight sync work to be stopped.",
            );
        }
        self.engine.read_only(true);
        Ok(())
    }

    fn finish_read_only(&mut self) {
        self.engine.read_only(false);
    }

    pub fn reconnect(
        &mut self,
        run: u64,
        delays: (Option<f64>, Option<f64>),
    ) -> Option<(f64, bool)> {
        self.engine
            .reconnect(run, delays.into())
            .map(|(retry, notify)| (retry.delay_ms, notify))
    }
}

pub(crate) struct ReadOnly(Rc<RefCell<Schedule>>);
impl Drop for ReadOnly {
    fn drop(&mut self) {
        self.0.borrow_mut().finish_read_only();
    }
}

impl ReadOnly {
    pub(crate) fn reserve(
        schedule: Rc<RefCell<Schedule>>,
        busy: bool,
    ) -> Result<Self, &'static str> {
        schedule.borrow_mut().begin_read_only(busy)?;
        Ok(Self(schedule))
    }

    pub(crate) fn check_open(&self) -> Result<(), &'static str> {
        self.0.borrow().check_open()
    }
}

#[allow(async_fn_in_trait)]
pub trait Session {
    type Error;
    fn attached(&self) -> bool;
    fn mismatch(&self) -> Self::Error;
    fn subscribe(&self) -> Result<(), Self::Error>;
    async fn newly_included(&self) -> Result<bool, Self::Error>;
    fn scheduled(&self) -> Result<(), Self::Error>;
    fn live(&self) -> Result<(), Self::Error>;
    fn ready(&self) -> Result<(), Self::Error>;
}

pub async fn initialize<I: Session>(
    schedule: &RefCell<Schedule>,
    run: u64,
    local: u64,
    server: u64,
    io: &I,
) -> Result<(), I::Error> {
    let current = || schedule.borrow().is_current(run) && io.attached();
    if !current() {
        return Ok(());
    }
    if local > server {
        return Err(io.mismatch());
    }
    schedule.borrow_mut().engine.handshake();
    io.subscribe()?;
    if !current() {
        return Ok(());
    }
    let pull = server > local || io.newly_included().await?;
    if !current() {
        return Ok(());
    }
    if pull {
        schedule.borrow_mut().queue(Work::Pull);
        io.scheduled()?;
    }
    if !current() {
        return Ok(());
    }
    let notify = schedule.borrow_mut().dispatch(Event::Connected).is_some();
    if notify {
        io.live()?;
    }
    if current() {
        io.ready()?;
    }
    Ok(())
}

pub(crate) use sync_core::planner::control::scan::Scan as Changes;

struct Poll<'a>(&'a RefCell<Schedule>);
impl Drop for Poll<'_> {
    fn drop(&mut self) {
        self.0.borrow_mut().engine.end_poll();
    }
}

pub async fn poll<E>(
    schedule: &RefCell<Schedule>,
    run: u64,
    scan: impl AsyncFnOnce() -> Result<Option<Changes>, E>,
) -> Result<bool, E> {
    if !schedule.borrow_mut().engine.begin_poll(run) {
        return Ok(false);
    }
    let _poll = Poll(schedule);
    let result = scan().await;
    if !schedule.borrow().is_current(run) {
        return Ok(false);
    }
    // A metadata-only poll must not clear deferred reads from a full scan.
    Ok(result?.is_some_and(|scan| {
        schedule.borrow_mut().observe(Input::ScanCompleted(scan)) == Command::Changed
    }))
}

#[cfg(test)]
mod tests;
