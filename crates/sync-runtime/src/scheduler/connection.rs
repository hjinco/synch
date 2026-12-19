mod lifetimes;
mod listener;
pub use lifetimes::{Abort, Lifetime, Lifetimes};
pub use listener::{Listener, ListenerHost, ListenerState};
mod isolated;
mod subscriptions;
use super::{Clock, Event, Timer, errors, lifecycle};
use crate::realtime::NegotiatedSession;
use crate::scheduler::{Scheduler, StoreWatch, queue::SerialQueue};
pub use isolated::{Events, Isolated, IsolatedSessions};
pub(crate) use isolated::{check_session, isolated};
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};
pub use subscriptions::Change;
use subscriptions::Subscriptions;

const MISMATCH: &str = "Sync was paused because this device's sync history no longer matches the remote vault. To resume syncing, disconnect and reconnect the remote vault in Synch settings.";

pub trait Socket: Clone {
    type Error: Clone + PartialEq;
    type Selection;
    fn cursor(&self) -> Result<u64, Self::Error>;
    fn close(&self) -> Result<(), Self::Error>;
    fn negotiated(&self) -> Result<NegotiatedSession, Self::Error>;
    fn protocol_error() -> Self::Error;
    fn require_protocol(&self, expected: crate::realtime::SyncProtocol) -> Result<(), Self::Error> {
        if self.negotiated()?.protocol != expected {
            return Err(Self::protocol_error());
        }
        Ok(())
    }
    fn supports_presence(&self) -> bool {
        self.negotiated().is_ok_and(|s| s.capabilities.presence)
    }
    fn storage(&self, watch: bool) -> Result<(), Self::Error>;
    fn watch(&self, ids: Option<&[String]>) -> Result<(), Self::Error>;
    fn publish(&self, update: Option<(&str, &Self::Selection)>) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait Host: Clock + errors::FailureHost<Self::Error> {
    type Error: Clone;
    type Socket: Socket<Error = Self::Error>;
    type Credentials;
    fn invalid(message: &'static str) -> Self::Error;
    async fn credentials(&self) -> Result<Self::Credentials, Self::Error>;
    async fn cursor(&self, auth: &Self::Credentials) -> Result<u64, Self::Error>;
    async fn open(&self, auth: Self::Credentials, cursor: u64)
    -> Result<Self::Socket, Self::Error>;
    fn abort(&self);
    fn mismatch(&self, message: &str) -> Self::Error;
    fn state(&self, name: &str) -> Result<(), Self::Error>;
    fn reconnect_delays(&self) -> (Option<f64>, Option<f64>) {
        (None, None)
    }
    fn storage(&self, socket: Option<&Self::Socket>) -> Result<(), Self::Error>;
    fn availability(&self, enabled: bool) -> Result<(), Self::Error>;
    fn reset_presence(&self) -> Result<(), Self::Error>;
    async fn unblock(
        &self,
        socket: &Self::Socket,
        changes: &crate::push::blocked::Changes,
    ) -> Result<(), Self::Error>;
    fn notify_blocked(&self) -> Result<(), Self::Error>;
    async fn newly_included(&self) -> Result<bool, Self::Error>;
    fn scheduled(&self) -> Result<(), Self::Error>;
    fn ready(&self) -> Result<(), Self::Error>;
}

// A socket cannot serve work after its local store has been detached.
#[derive(Clone)]
struct BoundSocket<S> {
    socket: S,
    store: StoreWatch,
}

// A separate barrier lets reentrant callers join this handshake without
// taking another place in the device socket queue behind unrelated history.
struct Attempt<E> {
    store: StoreWatch,
    epoch: u64,
    done: SerialQueue,
    error: RefCell<Option<E>>,
}

pub(crate) struct Connections<S: Socket> {
    epoch: Cell<u64>,
    session: RefCell<Option<BoundSocket<S>>>,
    attempt: RefCell<Option<Rc<Attempt<S::Error>>>>,
    watches: Subscriptions,
    surfaced: RefCell<Weak<RefCell<Vec<S::Error>>>>,
}
impl<S: Socket> Default for Connections<S> {
    fn default() -> Self {
        Self {
            epoch: Cell::new(0),
            session: RefCell::default(),
            attempt: RefCell::default(),
            watches: Subscriptions::default(),
            surfaced: RefCell::default(),
        }
    }
}

impl<S: Socket> Connections<S> {
    /// A handshake can overlap a drain. Each observes only the faults
    /// surfaced since it started. Cancellation drops the observation and
    /// the last caller releases the host errors, even across a reconnect.
    pub(crate) fn observe_errors(&self) -> impl Fn(&S::Error) -> bool {
        let active = self.surfaced.borrow().upgrade();
        let surfaced = active.unwrap_or_else(|| {
            let errors = Rc::new(RefCell::new(Vec::new()));
            self.surfaced.replace(Rc::downgrade(&errors));
            errors
        });
        let start = surfaced.borrow().len();
        move |error| surfaced.borrow()[start..].contains(error)
    }

    fn record_surface(&self, error: &S::Error) {
        let observer = self.surfaced.borrow().upgrade();
        if let Some(observer) = observer {
            observer.borrow_mut().push(error.clone());
        }
    }

    pub fn session(&self) -> Option<S> {
        self.session
            .borrow()
            .as_ref()
            .filter(|s| s.store.current())
            .map(|s| s.socket.clone())
    }
    fn attached(&self, epoch: u64) -> bool {
        self.epoch.get() == epoch
            && self
                .session
                .borrow()
                .as_ref()
                .is_some_and(|s| s.store.current())
    }
    /// Captured by socket listeners. Detach invalidates it before calling the host.
    pub fn epoch(&self) -> u64 {
        self.epoch.get()
    }
    pub fn connecting(&self) -> bool {
        self.attempt.borrow().is_some()
    }
    pub fn watching_storage(&self) -> bool {
        self.watches.storage.get()
    }

    fn report<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        epoch: u64,
        error: &S::Error,
    ) -> Result<(), S::Error> {
        // A send can close its socket before throwing. Preserve that error
        // for the caller while restricting terminal actions to its attachment.
        let response = errors::report(io.classify(error)?);
        if !matches!(response, errors::Response::Stop(_)) || self.attached(epoch) {
            errors::respond(io, error, response)?;
        }
        Ok(())
    }

    fn current(&self, ops: &Scheduler, run: u64, epoch: u64) -> bool {
        self.epoch.get() == epoch && ops.schedule.borrow().is_current(run)
    }

    pub(crate) async fn shared_socket<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
    ) -> Result<S, S::Error> {
        let store = ops.watch_store();
        ops.schedule.borrow_mut().start().map_err(H::invalid)?;
        let run = ops.schedule.borrow().status().generation;
        self.ensure(ops, io).await?;
        store.check(|| H::invalid(crate::scheduler::SESSION_STORE_CHANGED))?;
        self.session()
            .filter(|_| ops.schedule.borrow().is_current(run))
            .ok_or_else(|| H::invalid("Sync realtime session is not connected."))
    }

    pub async fn ensure<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
    ) -> Result<(), S::Error> {
        let run = ops.schedule.borrow().status().generation;
        let store = ops.watch_store();
        while store.current() && ops.schedule.borrow().is_current(run) {
            let pending = self.attempt.borrow().clone();
            let epoch = if let Some(attempt) = pending {
                if !attempt.store.current() && self.epoch.get() == attempt.epoch {
                    // Wake obsolete I/O before waiting for it to leave the device socket queue.
                    self.detach(io, Reset::Disconnect)?;
                }
                attempt.done.reserve().wait().await;
                // A caller for a replacement attachment may have joined its predecessor.
                // Its own handshake needs fresh credentials, even when the old one failed.
                if !attempt.store.current() {
                    continue;
                }
                if let Some(error) = attempt.error.borrow().clone() {
                    return Err(error);
                }
                attempt.epoch
            } else {
                if self.session().is_some() {
                    return Ok(());
                }
                if self.session.borrow().is_some() {
                    self.detach(io, Reset::Disconnect)?;
                    continue;
                }
                let epoch = self.epoch.get();
                let attempt = Rc::new(Attempt {
                    store: store.clone(),
                    epoch,
                    done: SerialQueue::default(),
                    error: RefCell::default(),
                });
                let _barrier = attempt.done.reserve();
                self.attempt.replace(Some(attempt.clone()));
                let _clear = ClearAttempt(self);
                // Handshake and policy initialization can hold a full scan.
                // Keep that state off the stack of every history and sync
                // caller, allocating only when we actually open a socket.
                let result = ops
                    .sockets
                    .submit(|| Box::pin(self.connect(ops, io, run, epoch, store.clone())))
                    .await;
                if let Err(error) = result {
                    attempt.error.replace(Some(error.clone()));
                    return Err(error);
                }
                epoch
            };
            // A restart can join a stale attempt. Open with fresh credentials
            // unless the failure already scheduled a reconnect for this run.
            if self.epoch.get() == epoch || ops.timers.armed(Timer::Reconnect) {
                break;
            }
        }
        Ok(())
    }

    async fn connect<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
        run: u64,
        epoch: u64,
        store: StoreWatch,
    ) -> Result<(), S::Error> {
        let current = || self.current(ops, run, epoch);
        if !current() {
            return Ok(());
        }
        let already_surfaced = self.observe_errors();
        let result = async {
            let check = || store.check(connection_changed::<H>);
            check()?;
            let notify = ops.schedule.borrow_mut().dispatch(Event::Connect);
            if let Some(name) = notify {
                io.state(name)?;
            }
            if !current() {
                return Ok(());
            }
            check()?;
            let auth = io.credentials().await?;
            if !current() {
                return Ok(());
            }
            check()?;
            let cursor = io.cursor(&auth).await?;
            if !current() {
                return Ok(());
            }
            check()?;
            let socket = io.open(auth, cursor).await?;
            if let Err(error) = check() {
                socket.close()?;
                return Err(error);
            }
            if !current() {
                return socket.close();
            }
            if let Err(error) = socket.negotiated() {
                socket.close()?;
                return Err(error);
            }
            self.session.replace(Some(BoundSocket {
                socket: socket.clone(),
                store: store.clone(),
            }));
            let session = Attached {
                timers: &ops.timers,
                links: self,
                io,
                socket,
                store: store.clone(),
                epoch,
            };
            lifecycle::initialize(
                &ops.schedule,
                run,
                cursor,
                session.socket.cursor()?,
                &session,
            )
            .await
        }
        .await;
        if let Err(error) = result {
            if !current() {
                return Ok(());
            }
            self.detach(io, Reset::Failed)?;
            if !ops.schedule.borrow().is_current(run) {
                return Ok(());
            }
            let kind = if store.current() {
                io.classify(&error)?
            } else {
                None
            };
            if !ops.schedule.borrow().is_current(run) {
                return Ok(());
            }
            // A terminal failure belongs to the attachment that authenticated the socket.
            if !store.current() {
                io.surface(&connection_changed::<H>())?;
            } else if let Some(stop) = errors::terminal(kind.as_ref()) {
                return errors::stop_for(io, &error, stop);
            } else if !already_surfaced(&error) {
                errors::respond(io, &error, errors::report(kind))?;
            }
            Self::schedule_retry(ops, io, run)?;
        }
        Ok(())
    }

    fn schedule_retry<H: Host<Socket = S, Error = S::Error>>(
        ops: &Scheduler,
        io: &H,
        run: u64,
    ) -> Result<(), S::Error> {
        if ops.timers.armed(Timer::Reconnect) {
            return Ok(());
        }
        let (base, max) = io.reconnect_delays();
        let (base, max) = (base.unwrap_or(3000.), max.unwrap_or(30000.));
        let plan = ops.schedule.borrow_mut().reconnect(run, base, max);
        if let Some((delay, notify)) = plan {
            ops.timers.set(io, Timer::Reconnect, Some(delay));
            if notify && ops.schedule.borrow().is_current(run) {
                io.state("reconnecting")?;
            }
        }
        Ok(())
    }

    fn detach<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        reset: Reset,
    ) -> Result<(), S::Error> {
        // Invalidate callbacks before abort/close, both of which may emit events.
        self.epoch.set(self.epoch.get() + 1);
        let socket = self.session.take().map(|bound| bound.socket);
        io.abort();
        let notifications = match reset {
            Reset::Failed if socket.is_none() => Ok(()),
            Reset::Stop => self.reset_presence(io),
            _ => io.storage(None).and_then(|_| self.reset_presence(io)),
        };
        if let Some(socket) = socket {
            socket.close()?;
        }
        notifications
    }

    pub fn stop<H: Host<Socket = S, Error = S::Error>>(&self, io: &H) -> Result<(), S::Error> {
        self.detach(io, Reset::Stop)
    }
    pub fn disconnected<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
    ) -> Result<(), S::Error> {
        let status = ops.schedule.borrow().status();
        if !status.active {
            return Ok(());
        }
        self.detach(io, Reset::Disconnect)?;
        Self::schedule_retry(ops, io, status.generation)
    }
    pub async fn resume<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
    ) -> Result<(), S::Error> {
        if !ops.schedule.borrow().active() {
            return Ok(());
        }
        ops.timers.set(io, Timer::Reconnect, None);
        self.ensure(ops, io).await
    }
    pub async fn policy<H: Host<Socket = S, Error = S::Error>>(
        &self,
        ops: &Scheduler,
        io: &H,
    ) -> Result<bool, S::Error> {
        let Some(bound) = self.session.borrow().clone().filter(|s| s.store.current()) else {
            return Ok(false);
        };
        let run = ops.schedule.borrow().status().generation;
        let session = Attached {
            timers: &ops.timers,
            links: self,
            io,
            socket: bound.socket,
            store: bound.store,
            epoch: self.epoch.get(),
        };
        let update = lifecycle::policy(&ops.schedule, run, &session).await;
        if let Err(error) = update.result
            && self.current(ops, run, session.epoch)
            && session.store.current()
        {
            self.report(io, session.epoch, &error)?;
        }
        Ok(update.push
            && ops.schedule.borrow().is_current(run)
            && session.store.check(connection_changed::<H>).is_ok())
    }
}

enum Reset {
    Stop,
    Disconnect,
    Failed,
}
struct ClearAttempt<'a, S: Socket>(&'a Connections<S>);
impl<S: Socket> Drop for ClearAttempt<'_, S> {
    fn drop(&mut self) {
        self.0.attempt.take();
    }
}

fn connection_changed<H: Host>() -> H::Error {
    H::invalid("Sync store changed during connection.")
}

struct Attached<'a, H: Host> {
    timers: &'a super::Timers,
    store: StoreWatch,
    links: &'a Connections<H::Socket>,
    io: &'a H,
    socket: H::Socket,
    epoch: u64,
}
impl<H: Host> lifecycle::Session for Attached<'_, H> {
    type Error = H::Error;
    fn attached(&self) -> bool {
        self.links.attached(self.epoch)
    }
    fn mismatch(&self) -> H::Error {
        self.io.mismatch(MISMATCH)
    }
    fn subscribe(&self) -> Result<(), H::Error> {
        self.timers.cancel(Timer::Reconnect);
        self.links.restore(self.io, &self.socket)?;
        self.store.check(connection_changed::<H>)
    }
    async fn unblock(&self, current: impl Fn() -> bool) -> lifecycle::PolicyUpdate<H::Error> {
        let changes = crate::push::blocked::Changes::default();
        let result = async {
            self.store.check(connection_changed::<H>)?;
            self.io.unblock(&self.socket, &changes).await
        }
        .await;
        let result = changes.finish(result, || {
            self.store.check(connection_changed::<H>)?;
            if current() {
                self.io.notify_blocked()?;
            }
            Ok(())
        });
        // A notification can synchronously replace the store.
        let attached = self.store.check(connection_changed::<H>);
        lifecycle::PolicyUpdate {
            push: changes.needs_push() && attached.is_ok(),
            result: result.and(attached),
        }
    }
    async fn newly_included(&self) -> Result<bool, H::Error> {
        self.store
            .during(connection_changed::<H>, async || {
                self.io.newly_included().await
            })
            .await
    }
    fn scheduled(&self) -> Result<(), H::Error> {
        self.io.scheduled()?;
        self.store.check(connection_changed::<H>)
    }
    fn live(&self) -> Result<(), H::Error> {
        self.io.state("live")?;
        self.store.check(connection_changed::<H>)
    }
    fn ready(&self) -> Result<(), H::Error> {
        self.io.ready()
    }
}

#[cfg(test)]
mod tests;
