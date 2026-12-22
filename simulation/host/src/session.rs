//! In-memory platform for the same vault session as the CLI and Wasm.
//! Directional drains are reserved for fault injection and benchmarks.
use crate::{Device, Error, Result, clock::Lane, device::vault_id, store::Store};
use futures_util::FutureExt;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};
use sync_runtime::{
    SyncRuntime,
    application::{self, ApplicationHost, Handshake, SessionHost, TransferHost, activity, blocks},
    operations::{FileOperation, FileSelection},
    realtime::NegotiatedSession,
    scheduler::{
        self, Tick, Timer,
        connection::{self, Host, Lifetimes},
        errors::{self, FailureHost},
    },
};

pub enum Request {
    Push,
    Pull,
    Retry,
    StartWatching,
    LocalChange,
    CursorChanged,
    ManualSync,
    SyncOnce,
}

pub(crate) struct Session {
    pub engine: Rc<SyncRuntime<Socket, Store>>,
    pub selection: Rc<FileSelection>,
    pub watching: Cell<bool>,
    links: Lifetimes<Socket, Cancellation>,
    timers: Rc<RefCell<BTreeMap<Timer, Rc<Tick>>>>,
    failure: RefCell<Option<Error>>,
}

impl Session {
    pub fn new(file_rules: sync_runtime::rules::FileRules) -> Self {
        Self {
            engine: Default::default(),
            selection: Rc::new(FileSelection::new(sync_runtime::rules::PathRules {
                config_dir: ".obsidian".into(),
                file_rules,
                vault_config_rules: Default::default(),
            })),
            watching: Cell::new(false),
            links: Default::default(),
            timers: Default::default(),
            failure: Default::default(),
        }
    }

    pub fn retry_delay(&self) -> Option<f64> {
        self.timers
            .borrow()
            .get(&Timer::SyncRetry)
            .map(|tick| tick.delay())
    }
}

impl Device {
    pub(crate) fn attach(&self) -> Result<()> {
        // The in-memory binding never performs I/O. Reopen can happen from
        // inside the clock's executor while other devices still hold tickets.
        self.session
            .engine
            .attach_vault(
                self.store.clone(),
                Default::default(),
                Ok(vault_id().to_string()),
                self,
                true,
                || false,
            )
            .now_or_never()
            .ok_or("Asynchronous in-memory binding")??;
        Ok(())
    }

    pub async fn drain(&self, upload: bool) -> Result<()> {
        self.transfer(if upload { Request::Push } else { Request::Pull })
            .await
    }

    async fn fire_timer(&self, kind: Timer) -> Result<()> {
        let Some(tick) = self.session.timers.borrow().get(&kind).cloned() else {
            return Ok(());
        };
        self.clock.wait(Lane::Timer, tick.delay()).await;
        // A second edit can replace the timer while the first is in flight.
        // Deliver the original callback, leaving its successor untouched.
        if !tick.repeats() {
            self.session
                .timers
                .borrow_mut()
                .retain(|_, current| !Rc::ptr_eq(current, &tick));
        }
        self.session.engine.tick(self, (*tick).clone()).await
    }

    pub(crate) fn transfer(&self, request: Request) -> impl Future<Output = Result<()>> + '_ {
        Box::pin(async move {
            let engine = &self.session.engine;
            let complete = match request {
                Request::Retry => {
                    if self.session.retry_delay().is_none() {
                        return Err("No retry scheduled".into());
                    }
                    self.fire_timer(Timer::SyncRetry).await?;
                    true
                }
                Request::StartWatching => {
                    engine.start_watching(self).await?;
                    true
                }
                Request::LocalChange => {
                    self.fire_timer(Timer::Push).await?;
                    true
                }
                Request::CursorChanged => {
                    engine.request_pull(self).await?;
                    true
                }
                Request::ManualSync => {
                    engine.sync_now(self).await?;
                    true
                }
                Request::SyncOnce => engine.sync_once(self, |_| Ok(())).await?.complete,
                Request::Push | Request::Pull => {
                    self.fire_timer(Timer::SyncRetry).await?;
                    self.check_failure()?;
                    let mut host = self.clone();
                    host.directional = true;
                    engine
                        .schedule_transfer(&host, matches!(request, Request::Push))
                        .await?;
                    true
                }
            };
            self.check_failure()?;
            complete
                .then_some(())
                .ok_or_else(|| "Incomplete one-shot sync".into())
        })
    }

    pub(crate) fn check_failure(&self) -> Result<()> {
        match self.session.failure.take() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

#[derive(Clone)]
pub struct Socket {
    cursor: u64,
    policy: NegotiatedSession,
    closed: Rc<Cell<bool>>,
}

impl connection::Socket for Socket {
    type Error = Error;
    type Selection = ();
    fn cursor(&self) -> Result<u64> {
        Ok(self.cursor)
    }
    fn close(&self) -> Result<()> {
        self.closed.set(true);
        Ok(())
    }
    fn negotiated(&self) -> Result<NegotiatedSession> {
        if self.closed.get() {
            return Err("Socket closed".into());
        }
        Ok(self.policy.clone())
    }
    fn protocol_error() -> Error {
        "Expected a V3 connection".into()
    }
    fn storage(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn watch(&self, _: Option<&[String]>) -> Result<()> {
        Ok(())
    }
    fn publish(&self, _: Option<(&str, &())>) -> Result<()> {
        Ok(())
    }
}

// Connection establishment on the virtual network is synchronous.
#[derive(Default)]
pub struct Cancellation;
impl connection::Abort for Cancellation {
    type Signal = ();
    fn signal(&self) {}
    fn abort(&self) {}
}
impl SessionHost<Socket> for Device {
    type Abort = Cancellation;
    fn lifetimes(&self) -> &Lifetimes<Socket, Cancellation> {
        &self.session.links
    }
    fn invalidate_stages(&self) {
        if let Some(stages) = &self.stages {
            stages.invalidate();
        }
    }
    fn close_stages(&self) {
        if let Some(stages) = &self.stages {
            stages.close();
        }
    }
}

impl Host for Device {
    type Socket = Socket;
    type Error = Error;
    type Credentials = Handshake<Store, ()>;
    fn invalid(message: &'static str) -> Error {
        message.into()
    }
    async fn credentials(&self) -> Result<Self::Credentials> {
        self.session
            .engine
            .handshake(|| self.session.links.signal())
    }
    async fn cursor(&self, auth: &Self::Credentials) -> Result<u64> {
        auth.cursor().await
    }
    async fn open(&self, _: Self::Credentials, cursor: u64) -> Result<Socket> {
        // A directional experiment withholds remote notifications until a
        // pull. A normal connection advertises the actual server head.
        Ok(Socket {
            cursor: if self.directional {
                cursor
            } else {
                self.remote.borrow().cursor
            },
            policy: self.negotiated(),
            closed: Default::default(),
        })
    }
    fn abort(&self) {
        self.session.links.cancel_auto();
    }
    fn mismatch(&self, message: &str) -> Error {
        message.into()
    }
    fn state(&self, _: &str) -> Result<()> {
        Ok(())
    }
    fn storage(&self, _: Option<&Socket>) -> Result<()> {
        Ok(())
    }
    fn availability(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn reset_presence(&self) -> Result<()> {
        Ok(())
    }
    fn notify_blocked(&self) -> Result<()> {
        Ok(())
    }
    async fn newly_included(&self) -> Result<bool> {
        if self.directional {
            return Ok(false);
        }
        self.session.engine.newly_included(self).await
    }
    fn scheduled(&self) -> Result<()> {
        self.session.engine.scheduled(self)
    }
    fn ready(&self) -> Result<()> {
        Ok(())
    }
}

impl scheduler::Clock for Device {
    fn schedule(&self, tick: scheduler::Tick) -> scheduler::CancelTimer {
        let timers = self.session.timers.clone();
        let kind = tick.kind();
        let tick = Rc::new(tick);
        timers.borrow_mut().insert(kind, tick.clone());
        Box::new(move || {
            timers
                .borrow_mut()
                .retain(|_, current| !Rc::ptr_eq(current, &tick));
        })
    }
}

impl scheduler::Control for Device {
    type Error = Error;
    fn scheduled(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn idle(&self) -> Result<()> {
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
    fn scan_error(&self, _: Error) {
        unreachable!("polling disabled")
    }
}

impl scheduler::Runtime for Device {
    fn retry(&self, _: scheduler::Retry) -> Result<()> {
        Ok(())
    }
}

impl FailureHost<Error> for Device {
    fn classify(&self, error: &Error) -> Result<Option<errors::Kind>> {
        Ok(errors::ErrorFacts {
            code: error.code().map(str::to_owned),
            ..Default::default()
        }
        .classify())
    }
    fn stop_active(&self) -> Result<bool> {
        self.session.engine.stop_if_active(self)
    }
    fn surface(&self, error: &Error) -> Result<()> {
        self.session
            .failure
            .borrow_mut()
            .get_or_insert_with(|| error.clone());
        Ok(())
    }
    fn stopped(&self, reason: errors::Stopped<'_, Error>) -> Result<()> {
        match reason {
            errors::Stopped::Error(_, e) => self.surface(e),
            errors::Stopped::Quota => self.surface(&"Storage quota exceeded".into()),
        }
    }
    fn unavailable(&self, e: &Error) -> Result<()> {
        self.surface(e)
    }
}

impl ApplicationHost<Socket> for Device {
    fn register_events(&self) -> Result<()> {
        self.session.watching.set(true);
        Ok(())
    }
    async fn failure(&self, error: Error, _: &'static str) -> Result<()> {
        self.surface(&error)
    }
    fn can_sync(&self) -> bool {
        !self.session.engine.disposed()
    }
    fn scan_io(&self) -> impl sync_runtime::operations::ScanHost<Error = Error> + '_ {
        self.clone()
    }
    fn report(&self, _: application::Event<'_>) -> Result<()> {
        Ok(())
    }
}

impl activity::Host<Store> for Device {
    type Error = Error;
    async fn counts(&self, _: &Store) -> Result<sync_vault_store::Progress> {
        Ok(Default::default())
    }
    fn publish(&self, _: activity::Snapshot) -> Result<()> {
        Ok(())
    }
}

impl TransferHost for Device {
    type Store = Store;
    type Files<'a> = Device;
    fn runtime(&self) -> &Rc<SyncRuntime<Socket, Store>> {
        &self.session.engine
    }
    fn files(&self) -> Device {
        self.clone()
    }
    fn progress(&self) -> &impl activity::Host<Store, Error = Error> {
        self
    }
    async fn quota_exceeded(&self) -> Result<()> {
        self.surface(&"Storage quota exceeded".into())
    }
    fn stale_revision(&self) -> Error {
        "Unresolved stale revision".into()
    }
}
impl application::LegacyTransfers for Device {}
impl blocks::Session for Device {
    async fn open_block(
        &self,
        socket: Socket,
        policy: FileOperation<Device>,
        _: bool,
    ) -> Result<(sync_content::v3::Id, impl blocks::Host<Error = Error>)> {
        connection::Socket::require_protocol(&socket, sync_runtime::realtime::SyncProtocol::V3)?;
        Ok((vault_id(), self.on_socket(socket, policy)))
    }
}
