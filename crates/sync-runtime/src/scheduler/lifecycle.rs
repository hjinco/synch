use super::{Batch, Connection, Event, Execution, Schedule, Work};
use serde::Deserialize;
use std::{cell::RefCell, rc::Rc};

impl Schedule {
    pub fn disposed(&self) -> bool {
        self.connection == Connection::Disposed
    }

    pub fn check_open(&self) -> Result<(), &'static str> {
        if self.disposed() {
            Err("Sync runtime is disposed.")
        } else {
            Ok(())
        }
    }

    pub(crate) fn read_only(&self) -> bool {
        self.connection == Connection::ReadOnly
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
        self.generation += 1;
        self.connection = Connection::Starting;
        Ok(true)
    }

    pub fn stop(&mut self) {
        if !self.active() {
            return;
        }
        self.connection = Connection::Stopped;
        self.reset_transfers();
    }

    pub(super) fn reset_transfers(&mut self) {
        self.interrupt_push();
        self.execution = Execution::Idle;
        self.pending = Batch::default();
        self.running = Batch::default();
        self.priority.clear();
        // Only a successful handshake resets the reconnect delay.
        self.reset_retry();
    }

    pub fn dispose(&mut self) {
        self.stop();
        self.connection = Connection::Disposed;
    }

    fn begin_read_only(&mut self, in_flight: bool) -> Result<(), &'static str> {
        if self.shared_session()? || in_flight {
            return Err(
                "Pull-only sync requires the auto-sync loop and all in-flight sync work to be stopped.",
            );
        }
        self.connection = Connection::ReadOnly;
        Ok(())
    }

    fn finish_read_only(&mut self) {
        if self.read_only() {
            self.connection = Connection::Stopped;
        }
    }

    pub fn reconnect(&mut self, run: u64, base: f64, max: f64) -> Option<(f64, bool)> {
        if !self.is_current(run) {
            return None;
        }
        Some((
            self.next_reconnect(base, max),
            self.dispatch(Event::Reconnect).is_some(),
        ))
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

/// A later failure cannot undo files already returned to the upload queue.
pub struct PolicyUpdate<E> {
    pub push: bool,
    pub result: Result<(), E>,
}

#[allow(async_fn_in_trait)]
pub trait Session {
    type Error;
    fn attached(&self) -> bool;
    fn mismatch(&self) -> Self::Error;
    fn subscribe(&self) -> Result<(), Self::Error>;
    async fn unblock(&self, current: impl Fn() -> bool) -> PolicyUpdate<Self::Error>;
    async fn newly_included(&self) -> Result<bool, Self::Error>;
    fn scheduled(&self) -> Result<(), Self::Error>;
    fn live(&self) -> Result<(), Self::Error>;
    fn ready(&self) -> Result<(), Self::Error>;
}

pub async fn policy<I: Session>(
    schedule: &RefCell<Schedule>,
    run: u64,
    io: &I,
) -> PolicyUpdate<I::Error> {
    let current = || schedule.borrow().is_current(run);
    let mut update = io.unblock(current).await;
    // A replacement socket in this run still needs to upload durable changes.
    update.push &= current();
    if update.push {
        schedule.borrow_mut().queue(Work::Push);
        update.result = update.result.and(io.scheduled());
    }
    update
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
    schedule.borrow_mut().reset_reconnect();
    io.subscribe()?;
    if !current() {
        return Ok(());
    }
    policy(schedule, run, io).await.result?;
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

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub files_queued_for_upsert: usize,
    pub files_queued_for_delete: usize,
}

struct Poll<'a>(&'a RefCell<Schedule>);
impl Drop for Poll<'_> {
    fn drop(&mut self) {
        self.0.borrow_mut().polling = false;
    }
}

pub async fn poll<E>(
    schedule: &RefCell<Schedule>,
    run: u64,
    scan: impl AsyncFnOnce() -> Result<Changes, E>,
) -> Result<bool, E> {
    if !schedule.borrow().is_current(run) || schedule.borrow().polling {
        return Ok(false);
    }
    schedule.borrow_mut().polling = true;
    let _poll = Poll(schedule);
    let result = scan().await;
    if !schedule.borrow().is_current(run) {
        return Ok(false);
    }
    let changes = result?;
    Ok(changes.files_queued_for_upsert > 0 || changes.files_queued_for_delete > 0)
}

#[cfg(test)]
mod tests;
