//! The queue owns each request until completion, even if its caller goes away.
//! Host callbacks and waiter wakeups always run outside the queue borrow.
use super::{Direction, Transfers, rejected_upload_bytes};
use crate::{push::payload::Uploaded, reply::Reply};
use std::{cell::RefCell, rc::Rc};
use sync_platform::Bytes;

#[allow(async_fn_in_trait)]
pub trait Host: Clone + 'static {
    type Error: 'static;
    type Log: 'static;
    /// Monotonic milliseconds.
    fn now(&self) -> f64;
    /// Schedule on a later turn of the runtime thread.
    fn spawn(&self, task: impl Future<Output = ()> + 'static);
    fn closed() -> Self::Error;
    fn congested(error: &Self::Error) -> bool;
    async fn begin(log: &Self::Log, stage: &str) -> Result<(), Self::Error>;
    fn end(log: &Self::Log, stage: &str, success: bool) -> Result<(), Self::Error>;
}

/// Only a server rejection can mean a duplicate, a quota limit or an oversized
/// file. Host failures retain their identity even if they carry an HTTP status.
pub enum UploadFailure<E> {
    Host(E),
    Rejected { error: E, status: u16, code: String },
}

// A quota or size rejection is a useful result for push, but still a failed
// request for diagnostics and adaptive admission.
enum Outcome<T, E> {
    Transferred(T, f64),
    Rejected(T, E),
}

// A job captures its typed reply. Admission hands it the driver, cancellation
// hands it an error. Waiting jobs need no reference back to the queue.
type Job<H> = Box<dyn FnOnce(Result<Driver<H>, <H as Host>::Error>)>;

struct State<H: Host> {
    queue: Transfers<Job<H>>,
    draining: Vec<Rc<Reply<()>>>,
}

#[derive(Clone)]
pub struct Driver<H: Host> {
    host: H,
    state: Rc<RefCell<State<H>>>,
}

impl<H: Host> Driver<H> {
    pub fn new(host: H) -> Self {
        Self {
            host,
            state: Rc::new(RefCell::new(State {
                queue: Transfers::default(),
                draining: vec![],
            })),
        }
    }

    fn release(&self, direction: Direction) {
        let now = self.host.now();
        let (ready, waiters) = {
            let mut state = self.state.borrow_mut();
            let ready = state.queue.release(direction, now);
            let waiters = if state.queue.drained() {
                std::mem::take(&mut state.draining)
            } else {
                vec![]
            };
            (ready, waiters)
        };
        for job in ready {
            job(Ok(self.clone()));
        }
        for waiter in waiters {
            waiter.settle(());
        }
    }

    async fn run<T>(
        &self,
        direction: Direction,
        started: f64,
        log: H::Log,
        work: impl Future<Output = Result<Outcome<T, H::Error>, H::Error>>,
    ) -> Result<T, H::Error> {
        let stage = match direction {
            Direction::Upload => "upload",
            Direction::Download => "download",
        };
        let result = match H::begin(&log, stage).await {
            Err(error) => Err(error),
            Ok(()) => {
                let result = work.await;
                let recorded = H::end(&log, stage, matches!(result, Ok(Outcome::Transferred(..))));
                match result {
                    Ok(Outcome::Transferred(value, bytes)) => {
                        recorded.map(|()| Outcome::Transferred(value, bytes))
                    }
                    // Preserve the request failure if recording it also failed.
                    other => other,
                }
            }
        };
        let now = self.host.now();
        match result {
            Ok(Outcome::Transferred(value, bytes)) => {
                self.state
                    .borrow_mut()
                    .queue
                    .succeeded(direction, bytes, now - started);
                Ok(value)
            }
            Ok(Outcome::Rejected(value, error)) => {
                self.failed(direction, now, &error);
                Ok(value)
            }
            Err(error) => {
                self.failed(direction, now, &error);
                Err(error)
            }
        }
    }

    fn failed(&self, direction: Direction, now: f64, error: &H::Error) {
        let congested = H::congested(error);
        self.state
            .borrow_mut()
            .queue
            .failed(direction, now, congested);
    }

    async fn submit<T: 'static>(
        &self,
        direction: Direction,
        log: H::Log,
        work: impl Future<Output = Result<Outcome<T, H::Error>, H::Error>> + 'static,
    ) -> Result<T, H::Error> {
        let reply = Rc::new(Reply::default());
        let sender = reply.clone();
        let job: Job<H> = Box::new(move |admission| {
            let driver = match admission {
                Ok(driver) => driver,
                Err(error) => return sender.settle(Err(error)),
            };
            let started = driver.host.now();
            let host = driver.host.clone();
            host.spawn(async move {
                sender.settle(driver.run(direction, started, log, work).await);
                // Let the caller close admission before the next job starts.
                driver
                    .host
                    .clone()
                    .spawn(async move { driver.release(direction) });
            });
        });
        let now = self.host.now();
        let ready = self.state.borrow_mut().queue.submit(direction, job, now);
        match ready {
            Ok(jobs) => {
                for job in jobs {
                    job(Ok(self.clone()));
                }
            }
            Err(job) => job(Err(H::closed())),
        }
        reply.wait().await
    }

    pub async fn download<B: Bytes + 'static>(
        &self,
        log: H::Log,
        work: impl Future<Output = Result<B, H::Error>> + 'static,
    ) -> Result<B, H::Error> {
        self.submit(Direction::Download, log, async move {
            let bytes = work.await?;
            let size = bytes.len() as f64;
            Ok(Outcome::Transferred(bytes, size))
        })
        .await
    }

    pub async fn upload(
        &self,
        log: H::Log,
        size: f64,
        work: impl Future<Output = Result<(), UploadFailure<H::Error>>> + 'static,
    ) -> Result<Uploaded, H::Error> {
        self.submit(Direction::Upload, log, async move {
            match work.await {
                Ok(()) => Ok(Outcome::Transferred(Uploaded::Ready, size)),
                Err(UploadFailure::Host(error)) => Err(error),
                Err(UploadFailure::Rejected {
                    error,
                    status,
                    code,
                }) => {
                    if let Some(bytes) = rejected_upload_bytes(status) {
                        return Ok(Outcome::Transferred(Uploaded::Ready, bytes));
                    }
                    match Uploaded::rejection(status, &code) {
                        Some(reason) => Ok(Outcome::Rejected(reason, error)),
                        None => Err(error),
                    }
                }
            }
        })
        .await
    }

    /// Stop admission immediately. Each caller can independently await both lanes.
    pub fn close(&self) -> impl Future<Output = ()> + use<H> {
        let (queued, waiter) = {
            let mut state = self.state.borrow_mut();
            let queued = state.queue.close();
            let waiter = (!state.queue.drained()).then(|| {
                let reply = Rc::new(Reply::default());
                state.draining.push(reply.clone());
                reply
            });
            (queued, waiter)
        };
        for job in queued {
            job(Err(H::closed()));
        }
        async move {
            if let Some(waiter) = waiter {
                waiter.wait().await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
