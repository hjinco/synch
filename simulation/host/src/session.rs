//! In-memory platform for the same vault session as the CLI and Wasm.
//! Directional drains are reserved for fault injection and benchmarks.
#[cfg(feature = "correctness")]
mod history;
#[cfg(feature = "correctness")]
pub(crate) mod network;
mod timers;
use crate::{Device, Error, Result, device::vault_id, store::Store};
use futures_util::FutureExt;
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_protocol::realtime::NegotiatedSession;
#[cfg(not(synch_legacy_direction))]
pub(crate) use sync_resources::transfer::Direction;
#[cfg(synch_legacy_direction)]
pub(crate) type Direction = bool;
use sync_runtime::{
    SyncRuntime,
    driver::{
        self, Tick, Timer,
        connection::{self, Host, Lifetimes},
        errors::{self, FailureHost},
    },
    ports::TransferHost,
    runtime::{self, ApplicationHost, Handshake, SessionHost, activity},
    session::{FileOperation, FileSelection},
    transfer::v3 as blocks,
};

#[cfg(feature = "correctness")]
use crate::replay::events::{Event, Status, Work};

#[cfg_attr(
    feature = "correctness",
    derive(
        Clone,
        Copy,
        Debug,
        PartialEq,
        Eq,
        serde::Serialize,
        serde::Deserialize
    )
)]
#[cfg_attr(feature = "correctness", serde(rename_all = "kebab-case"))]
pub enum Request {
    Push,
    Pull,
    Retry,
    #[cfg(feature = "correctness")]
    StartWatching,
    #[cfg(feature = "correctness")]
    LocalChange,
    #[cfg(feature = "correctness")]
    ManualSync,
    #[cfg(feature = "correctness")]
    SyncOnce,
}

pub(crate) struct Session {
    pub engine: Rc<SyncRuntime<Socket, Store>>,
    pub selection: Rc<FileSelection>,
    #[cfg(feature = "correctness")]
    pub prefer_remote: Cell<bool>,
    pub watching: Cell<bool>,
    pub startup_scan: Cell<bool>,
    links: Lifetimes<Socket, Cancellation>,
    pub(crate) timers: timers::Timers,
    #[cfg(feature = "correctness")]
    listener: RefCell<std::rc::Weak<Link>>,
    failure: RefCell<Option<Error>>,
}

impl Session {
    pub fn new(file_rules: sync_rules::FileRules) -> Self {
        Self {
            engine: Default::default(),
            selection: Rc::new(FileSelection::new(sync_rules::PathRules {
                config_dir: ".obsidian".into(),
                file_rules,
                vault_config_rules: Default::default(),
            })),
            #[cfg(feature = "correctness")]
            prefer_remote: Cell::new(false),
            watching: Cell::new(false),
            startup_scan: Cell::new(false),
            links: Default::default(),
            timers: Default::default(),
            #[cfg(feature = "correctness")]
            listener: Default::default(),
            failure: Default::default(),
        }
    }

    pub fn retry_pending(&self) -> bool {
        self.timers.armed(Timer::SyncRetry)
    }
}

impl Device {
    fn link_with_cursor(&self, _auth: Handshake<Store, ()>, cursor: u64) -> Rc<Link> {
        #[cfg(feature = "correctness")]
        if let Some(server) = &self.remote.borrow().engine {
            server.begin_v3();
        }
        Rc::new(Link {
            cursor,
            policy: self.negotiated(),
            closed: Default::default(),
            #[cfg(feature = "correctness")]
            events: network::Events::new(_auth),
        })
    }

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

    pub fn transfer(&self, request: Request) -> impl Future<Output = Result<()>> + '_ {
        Box::pin(async move {
            #[cfg(feature = "correctness")]
            let op = self.clock.started(Work::Transfer(request));
            let result = self.execute_transfer(request).await;
            #[cfg(feature = "correctness")]
            if let Some(op) = op {
                op.result(&result, |_| Status::Complete);
            }
            result
        })
    }

    async fn execute_transfer(&self, request: Request) -> Result<()> {
        let engine = &self.session.engine;
        let complete = match request {
            Request::Retry => {
                if !self.session.retry_pending() {
                    return Err("No retry scheduled".into());
                }
                self.fire_timer(Timer::SyncRetry).await?;
                true
            }
            #[cfg(feature = "correctness")]
            Request::StartWatching => {
                if !self.session.watching.get() || !engine.active() {
                    // Seeding may have left a transfer-only connection open.
                    #[cfg(not(synch_legacy_direction))]
                    engine.stop_auto_sync(self, runtime::StopScope::All)?;
                    #[cfg(synch_legacy_direction)]
                    engine.stop_auto_sync(self, true)?;
                    engine.start_watching(self).await?;
                }
                true
            }
            #[cfg(feature = "correctness")]
            Request::LocalChange => {
                self.fire_timer(Timer::Push).await?;
                true
            }
            #[cfg(feature = "correctness")]
            Request::ManualSync => {
                engine.sync_now(self).await?;
                true
            }
            #[cfg(feature = "correctness")]
            Request::SyncOnce => {
                let result = engine.sync_once(self, |_| Ok(())).await;
                self.session.watching.set(false);
                result?.complete
            }
            Request::Push | Request::Pull => {
                // Directional test requests bypass the application startup scan.
                // Rebuild unsent edits from disk before the first transfer.
                if self.session.startup_scan.get() {
                    sync_runtime::session::queue_scan(self.clone())?.await?;
                    self.session.startup_scan.set(false);
                }
                self.fire_timer(Timer::SyncRetry).await?;
                self.check_failure()?;
                let mut host = self.clone();
                host.directional = true;
                #[cfg(not(synch_legacy_direction))]
                let direction = if matches!(request, Request::Push) {
                    Direction::Upload
                } else {
                    Direction::Download
                };
                #[cfg(synch_legacy_direction)]
                let direction = matches!(request, Request::Push);
                engine.schedule_transfer(&host, direction).await?;
                true
            }
        };
        self.check_failure()?;
        complete
            .then_some(())
            .ok_or_else(|| "Incomplete one-shot sync".into())
    }

    pub fn check_failure(&self) -> Result<()> {
        match self.session.failure.take() {
            Some(error) => Err(error),
            None => Ok(()),
        }
    }
}

#[derive(Clone)]
pub struct Socket(Rc<Link>);

struct Link {
    cursor: u64,
    policy: NegotiatedSession,
    closed: Cell<bool>,
    #[cfg(feature = "correctness")]
    events: network::Events,
}

impl connection::Socket for Socket {
    type Error = Error;
    type Selection = ();
    fn cursor(&self) -> Result<u64> {
        Ok(self.0.cursor)
    }
    fn close(&self) -> Result<()> {
        self.0.closed.set(true);
        Ok(())
    }
    fn negotiated(&self) -> Result<NegotiatedSession> {
        if self.0.closed.get() {
            return Err("Socket closed".into());
        }
        Ok(self.0.policy)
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
    async fn open(&self, _auth: Self::Credentials, cursor: u64) -> Result<Socket> {
        // A directional experiment withholds remote notifications until a
        // pull. A normal connection advertises the actual server head.
        let cursor = if self.directional {
            cursor
        } else {
            self.remote.borrow().cursor
        };
        let link = self.link_with_cursor(_auth, cursor);
        #[cfg(feature = "correctness")]
        if self.session.watching.get() {
            self.listen(&link);
        }
        Ok(Socket(link))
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
        #[cfg(feature = "correctness")]
        self.connection_ready();
        Ok(())
    }
}

impl driver::Control for Device {
    #[cfg(feature = "correctness")]
    fn planned_turn(&self, turn: driver::trace::Turn<'_>) {
        self.clock.planned_turn(turn);
    }
    type Error = Error;
    fn scheduled(&self, _deferred: bool) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.clock.event(|peer| Event::Scheduled {
            peer,
            deferred: _deferred,
        });
        Ok(())
    }
    fn idle(&self) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.clock.event(Event::Idle);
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
    fn retry(&self, _retry: driver::Retry) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.clock.event(|peer| Event::Retry {
            peer,
            attempt: _retry.attempt,
            delay_ms: _retry.delay_ms,
        });
        Ok(())
    }
}

impl FailureHost<Error> for Device {
    fn classify(&self, error: &Error) -> Result<Option<errors::Kind>> {
        Ok(errors::ErrorFacts {
            code: error.code().map(str::to_owned),
            realtime: matches!(error, Error::Rejected(_)),
            ..Default::default()
        }
        .classify())
    }
    fn stop_active(&self) -> Result<bool> {
        self.session.engine.stop_if_active(self)
    }
    fn surface(&self, error: &Error) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.clock.event(|peer| Event::Surfaced(peer, error.into()));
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
    fn scan_io(&self) -> impl sync_runtime::session::ScanHost<Error = Error> + '_ {
        self.clone()
    }
    fn report(&self, _event: runtime::Event<'_>) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.clock.event(|peer| Event::sync(peer, _event));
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
impl sync_runtime::transfer::v2::LegacyTransfers for Device {}
impl blocks::Session for Device {
    async fn open_block(
        &self,
        socket: Socket,
        policy: FileOperation<Device>,
        _: Direction,
    ) -> Result<(sync_content::v3::Id, impl blocks::Host<Error = Error>)> {
        connection::Socket::require_protocol(&socket, sync_protocol::realtime::SyncProtocol::V3)?;
        Ok((vault_id(), self.on_socket(socket, policy)))
    }
}
