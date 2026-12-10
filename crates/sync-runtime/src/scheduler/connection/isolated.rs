use super::{Connections, Host, MISMATCH, Operations, Socket};
use crate::operations::StoreWatch;
use std::{
    cell::RefCell,
    rc::{Rc, Weak},
};

const REPLICA_MISMATCH: &str = "This device's sync history no longer matches the remote vault. Move .synch/sync.sqlite aside, then run `synch vault connect --vault-id <id>` to rebuild this read-only replica's sync state.";

// Cancellation and the operation share ownership. Either may close
// first, including when the socket arrives after cancellation.
pub struct Events<S: Socket> {
    failure: RefCell<Option<S::Error>>,
    socket: RefCell<Option<S>>,
}
impl<S: Socket> Events<S> {
    pub fn fail(&self, error: S::Error) {
        self.failure.borrow_mut().get_or_insert(error);
    }
    fn close(&self) -> Result<(), S::Error> {
        if let Some(socket) = self.socket.take() {
            socket.close()?;
        }
        Ok(())
    }
}

/// History requests run on the serial socket queue. Pull-only runs exclusively.
/// Each group has at most one active socket. None permanently cancels queued
/// requests in this group, even when a new group starts immediately.
pub struct IsolatedSessions<S: Socket> {
    active: RefCell<Option<Weak<Events<S>>>>,
}

impl<S: Socket> Default for IsolatedSessions<S> {
    fn default() -> Self {
        Self {
            active: RefCell::new(Some(Weak::new())),
        }
    }
}

impl<S: Socket> IsolatedSessions<S> {
    pub fn cancel(&self) {
        if let Some(events) = self.active.take().and_then(|weak| weak.upgrade()) {
            let _ = events.close();
        }
    }
}

#[allow(async_fn_in_trait)]
pub trait Isolated {
    type Error: Clone;
    type Socket: Socket<Error = Self::Error>;
    type Token;
    fn sessions(&self) -> &IsolatedSessions<Self::Socket>;
    fn invalid(message: &'static str) -> Self::Error;
    fn mismatch(&self, message: &str) -> Self::Error;
    async fn cursor(&self) -> Result<u64, Self::Error>;
    async fn token(&self) -> Result<Self::Token, Self::Error>;
    async fn open(
        &self,
        token: Self::Token,
        cursor: u64,
        events: Rc<Events<Self::Socket>>,
    ) -> Result<Self::Socket, Self::Error>;
}

struct Lease<S: Socket>(Rc<Events<S>>);
impl<S: Socket> Drop for Lease<S> {
    fn drop(&mut self) {
        let _ = self.0.close();
    }
}

pub(crate) fn check_session<I: Isolated>(store: &StoreWatch) -> Result<(), I::Error> {
    store.check(|| I::invalid(crate::operations::SESSION_STORE_CHANGED))
}

pub(crate) async fn isolated<I: Isolated, T>(
    io: &I,
    store: &StoreWatch,
    replica: bool,
    work: impl AsyncFnOnce(I::Socket) -> Result<T, I::Error>,
) -> Result<T, I::Error> {
    let events = Rc::new(Events {
        failure: RefCell::default(),
        socket: RefCell::default(),
    });
    let check = || {
        if io.sessions().active.borrow().is_none() {
            return Err(I::invalid("Sync session was stopped."));
        }
        check_session::<I>(store)?;
        events.failure.borrow().clone().map_or(Ok(()), Err)
    };
    check()?;
    let cursor = io.cursor().await?;
    check()?;
    let token = io.token().await?;
    check()?;
    io.sessions().active.replace(Some(Rc::downgrade(&events)));
    let _lease = Lease(events.clone());
    let socket = io.open(token, cursor, events.clone()).await?;
    events.socket.replace(Some(socket.clone()));
    let result = async {
        check()?;
        if cursor > socket.cursor()? {
            return Err(io.mismatch(if replica { REPLICA_MISMATCH } else { MISMATCH }));
        }
        check()?;
        let value = work(socket).await?;
        check()?;
        Ok(value)
    }
    .await;
    events.close()?;
    result
}

impl<S: Socket> Connections<S> {
    /// A history request made while stopped retains its place even if auto
    /// sync starts before the request reaches the front of the socket queue.
    pub async fn with_session<H, I, T>(
        &self,
        ops: &Operations,
        io: &H,
        history: Option<I>,
        work: impl AsyncFnOnce(S) -> Result<T, S::Error>,
    ) -> Result<T, S::Error>
    where
        H: Host<Socket = S, Error = S::Error>,
        I: Isolated<Socket = S, Error = S::Error>,
    {
        let store = ops.watch_store();
        let shared = ops.schedule.borrow().shared_session().map_err(I::invalid)?;
        if !shared && let Some(isolated_io) = history {
            return ops
                .sockets
                .submit(move || async move { isolated(&isolated_io, &store, false, work).await })
                .await;
        }
        ops.schedule.borrow_mut().start().map_err(I::invalid)?;
        let run = ops.schedule.borrow().status().generation;
        self.ensure(ops, io).await?;
        let socket = self
            .session()
            .filter(|_| ops.schedule.borrow().is_current(run))
            .ok_or_else(|| I::invalid("Sync realtime session is not connected."))?;
        if history.is_some() {
            return store
                .during(
                    || I::invalid(crate::operations::SESSION_STORE_CHANGED),
                    async || work(socket).await,
                )
                .await;
        }
        work(socket).await
    }
}
