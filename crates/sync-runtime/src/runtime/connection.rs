//! Start, pause and shut down connections. Isolated history keeps its own lifetime.
use super::{StopScope, SyncRuntime};
use crate::{
    SessionStore,
    driver::{
        self,
        connection::{Abort, Host, Isolated, Lifetime, Lifetimes, Socket, isolated},
    },
};
use std::rc::Rc;

pub trait SessionHost<S: Socket>:
    Host<Socket = S, Error = S::Error> + driver::Driver<Error = S::Error>
{
    type Abort: Abort;
    fn invalidate_stages(&self) {}
    fn close_stages(&self) {}
    fn lifetimes(&self) -> &Lifetimes<S, Self::Abort>;
}

impl<S: Socket, T> SyncRuntime<S, T> {
    pub fn active_protocol(&self) -> Option<sync_protocol::realtime::SyncProtocol> {
        Some(self.links.session()?.negotiated().ok()?.protocol)
    }

    pub async fn start<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        let started = self
            .session
            .scheduler
            .schedule
            .borrow_mut()
            .start()
            .map_err(H::invalid)?;
        if self.session.scheduler.schedule.borrow().needs_handshake() {
            self.links.ensure(&self.session.scheduler, host).await?;
        }
        self.session.scheduler.refresh_polling(host);
        Ok(started)
    }

    pub(crate) async fn resume(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.links.resume(&self.session.scheduler, host).await?;
        self.session.scheduler.refresh_polling(host);
        Ok(())
    }

    /// A paused read keeps its place and cancellation lifetime even if auto
    /// sync starts before it reaches the front of the socket queue.
    pub(crate) async fn with_history<
        H: SessionHost<S>,
        I: Isolated<Socket = S, Error = S::Error>,
        O,
    >(
        &self,
        host: &H,
        open: impl FnOnce(Rc<Lifetime<S, H::Abort>>) -> I,
        work: impl AsyncFnOnce(S) -> Result<O, S::Error>,
    ) -> Result<O, S::Error>
    where
        T: SessionStore<Error = S::Error>,
    {
        let scheduler = &self.session.scheduler;
        scheduler
            .track_session(async {
                let shared = scheduler
                    .schedule
                    .borrow()
                    .shared_session()
                    .map_err(H::invalid)?;
                let attachment = self.attachment()?;
                if !shared {
                    let io = open(host.lifetimes().history());
                    return scheduler
                        .sockets
                        .submit(move || async move {
                            isolated(
                                &io,
                                &attachment.watch,
                                async || attachment.store.cursor().await,
                                false,
                                work,
                            )
                            .await
                        })
                        .await;
                }
                let socket = self.links.shared_socket(scheduler, host).await?;
                attachment
                    .watch
                    .during(
                        || H::invalid(crate::driver::SESSION_STORE_CHANGED),
                        async || work(socket).await,
                    )
                    .await
            })
            .await
    }

    /// Detach needs the live connection even when sync was paused. Cancel
    /// isolated history first so its socket can yield the device queue.
    pub async fn detach_remote<H: SessionHost<S>>(
        &self,
        host: &H,
        send: impl AsyncFnOnce(S) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        self.session
            .scheduler
            .track_session(async {
                host.lifetimes().cancel_history();
                send(
                    self.links
                        .shared_socket(&self.session.scheduler, host)
                        .await?,
                )
                .await
            })
            .await
    }

    pub fn stop<H: SessionHost<S>>(&self, host: &H, scope: StopScope) -> Result<(), S::Error> {
        self.cycles.invalidate();
        self.session.scheduler.stop_sync();
        // A replica exclusively owns the transfer stages until its lease
        // ends. Only shutdown closes them and cancels the replica socket.
        if !self.session.scheduler.schedule.borrow().read_only() {
            host.invalidate_stages();
        }
        if scope == StopScope::All {
            host.lifetimes().cancel_history();
        }
        self.links.stop(host)
    }

    pub fn stop_if_active<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        if !self.session.scheduler.active() {
            return Ok(false);
        }
        self.stop(host, StopScope::All)?;
        Ok(true)
    }

    pub fn shutdown<
        H: SessionHost<S>,
        D: sync_resources::transfer::Host,
        R: AsyncFnOnce() -> Result<(), S::Error>,
    >(
        self: Rc<Self>,
        host: H,
        transfers: sync_resources::transfer::Driver<D>,
        release: R,
    ) -> impl Future<Output = Result<(), S::Error>> + use<S, T, H, D, R> {
        self.activities.borrow_mut().invalidate();
        let runtime = self.clone();
        let shutdown = self.session.scheduler.shutdown(
            move || {
                // Admission is closed before any rejection or socket callback
                // can reenter. Cancel sockets immediately, even with active I/O.
                host.close_stages();
                let drained = transfers.close();
                host.lifetimes().cancel_replica();
                let stopped = runtime.stop(&host, StopScope::All);
                async move {
                    drained.await;
                    stopped
                }
            },
            release,
        );
        async move {
            let result = shutdown.await;
            // A caller can retain the disposed runtime to close its store later.
            // Release the shared coordinator so it cannot keep a dead session's
            // upload attempts alive when the store is reopened.
            if let Some((_, coordinator)) = self.store.borrow_mut().as_mut() {
                *coordinator = Default::default();
            }
            result
        }
    }
}
