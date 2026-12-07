use super::{Connections, Host, MISMATCH, Operations, Socket};
use std::{cell::RefCell, rc::Rc};

const REPLICA_MISMATCH: &str = "This device's sync history no longer matches the remote vault. Move .synch/sync.sqlite aside, then run `synch vault connect --vault-id <id>` to rebuild this read-only replica's sync state.";

// The abort listener and the operation share ownership. Either may close
// first, including when the socket arrives after cancellation.
pub struct Events<S: Socket> {
    failure: RefCell<Option<S::Error>>,
    socket: RefCell<Option<S>>,
}
impl<S: Socket> Events<S> {
    pub fn fail(&self, error: S::Error) {
        self.failure.borrow_mut().get_or_insert(error);
    }
    pub fn close(&self) -> Result<(), S::Error> {
        if let Some(socket) = self.socket.take() {
            socket.close()?;
        }
        Ok(())
    }
}

#[allow(async_fn_in_trait)]
pub trait Isolated {
    type Error: Clone;
    type Socket: Socket<Error = Self::Error>;
    type Token;
    fn aborted(&self) -> bool;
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
    fn detach(&self);
}

struct Lease<'a, I: Isolated> {
    io: &'a I,
    events: Rc<Events<I::Socket>>,
}
impl<I: Isolated> Drop for Lease<'_, I> {
    fn drop(&mut self) {
        self.io.detach();
        let _ = self.events.close();
    }
}

pub async fn isolated<I: Isolated, T>(
    io: &I,
    replica: bool,
    work: impl AsyncFnOnce(I::Socket) -> Result<T, I::Error>,
) -> Result<T, I::Error> {
    let events = Rc::new(Events {
        failure: RefCell::default(),
        socket: RefCell::default(),
    });
    let check = || {
        if io.aborted() {
            return Err(I::invalid("Sync session was stopped."));
        }
        events.failure.borrow().clone().map_or(Ok(()), Err)
    };
    check()?;
    let cursor = io.cursor().await?;
    check()?;
    let token = io.token().await?;
    check()?;
    let _lease = Lease {
        io,
        events: events.clone(),
    };
    let socket = io.open(token, cursor, events.clone()).await?;
    events.socket.replace(Some(socket.clone()));
    let result = async {
        check()?;
        if cursor > socket.cursor()? {
            return Err(io.mismatch(if replica { REPLICA_MISMATCH } else { MISMATCH }));
        }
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
        history: Option<impl FnOnce() -> Result<I, S::Error>>,
        work: impl AsyncFnOnce(S) -> Result<T, S::Error>,
    ) -> Result<T, S::Error>
    where
        H: Host<Socket = S, Error = S::Error>,
        I: Isolated<Socket = S, Error = S::Error>,
    {
        let shared = ops.schedule.borrow().shared_session().map_err(I::invalid)?;
        if !shared && let Some(open) = history {
            let isolated_io = open()?;
            return ops
                .sockets
                .submit(move || async move { isolated(&isolated_io, false, work).await })
                .await;
        }
        ops.schedule.borrow_mut().start().map_err(I::invalid)?;
        let run = ops.schedule.borrow().status().generation;
        self.ensure(ops, io).await?;
        let socket = self
            .session()
            .filter(|_| ops.schedule.borrow().is_current(run))
            .ok_or_else(|| I::invalid("Sync realtime session is not connected."))?;
        work(socket).await
    }
}
