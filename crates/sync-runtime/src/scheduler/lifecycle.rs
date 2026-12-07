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

    /// History borrows a live loop or opens an isolated socket while stopped.
    pub fn shared_session(&self) -> Result<bool, &'static str> {
        self.check_open()?;
        if self.connection == Connection::ReadOnly {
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
        if self.connection == Connection::ReadOnly {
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

#[allow(async_fn_in_trait)]
pub trait Replica {
    type Error;
    fn invalid(message: &'static str) -> Self::Error;
    async fn dirty(&self) -> Result<bool, Self::Error>;
    async fn blocked(&self, reason: &str) -> Result<bool, Self::Error>;
    async fn pull(&self) -> Result<(), Self::Error>;
}

struct ReadOnly(Rc<RefCell<Schedule>>);
impl Drop for ReadOnly {
    fn drop(&mut self) {
        self.0.borrow_mut().finish_read_only();
    }
}

// Reserve before returning to the caller, including before the first store read.
pub fn read_only<I: Replica>(
    schedule: Rc<RefCell<Schedule>>,
    in_flight: bool,
    io: I,
) -> Result<impl Future<Output = Result<(), I::Error>>, I::Error> {
    schedule
        .borrow_mut()
        .begin_read_only(in_flight)
        .map_err(I::invalid)?;
    let lease = ReadOnly(schedule);
    Ok(async move {
        let lease = lease;
        if io.dirty().await?
            || io.blocked("file_too_large").await?
            || io.blocked("incompatible_path").await?
        {
            return Err(I::invalid(
                "Pull-only sync requires a read-only replica with no pending local changes. Use a fresh backup directory or resolve the pending changes with `synch sync` first.",
            ));
        }
        lease.0.borrow().check_open().map_err(I::invalid)?;
        io.pull().await
    })
}

#[allow(async_fn_in_trait)]
pub trait Session {
    type Error;
    fn attached(&self) -> bool;
    fn mismatch(&self) -> Self::Error;
    fn subscribe(&self) -> Result<(), Self::Error>;
    async fn unblock(&self) -> Result<bool, Self::Error>;
    async fn newly_included(&self) -> Result<bool, Self::Error>;
    fn scheduled(&self) -> Result<(), Self::Error>;
    fn live(&self) -> Result<(), Self::Error>;
    fn ready(&self) -> Result<(), Self::Error>;
}

pub async fn policy<I: Session>(
    schedule: &RefCell<Schedule>,
    run: u64,
    io: &I,
) -> Result<bool, I::Error> {
    // A replacement socket in this run still needs to upload durable changes.
    if !io.unblock().await? || !schedule.borrow().is_current(run) {
        return Ok(false);
    }
    schedule.borrow_mut().queue(Work::Push);
    io.scheduled()?;
    Ok(true)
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
    policy(schedule, run, io).await?;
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
