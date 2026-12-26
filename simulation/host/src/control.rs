//! Low-level hooks for deterministic scheduling and observation. The
//! correctness driver owns the scenarios, retry policy and assertions.
mod legacy;
use crate::{Device, Result, Simulation};
pub use crate::{
    clock::{Clock, Lane},
    fault::Faults,
    session::Request,
};
pub use legacy::LegacyFile;
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    future::poll_fn,
    pin::Pin,
    rc::Rc,
    task::Poll,
};
use sync_protocol::transport::v3::Request as WireRequest;
use sync_runtime::driver::Timer;

type Selector = Box<dyn FnMut(&[u64]) -> u64>;

struct Control {
    choose: RefCell<Selector>,
    remaining: Cell<usize>,
}

#[derive(Clone)]
pub(crate) struct Controller(Rc<Control>);

impl Controller {
    pub fn choose(&self, jobs: &[u64]) -> u64 {
        (self.0.choose.borrow_mut())(jobs)
    }

    pub fn poll(&self) {
        self.0.remaining.update(|steps| {
            steps
                .checked_sub(1)
                .expect("simulation poll limit exceeded")
        });
    }
}

impl Simulation {
    pub fn controlled_clock(&self, choose: impl FnMut(&[u64]) -> u64 + 'static) -> Clock {
        let clock = self.clock.clone();
        let control = Controller(Rc::new(Control {
            choose: RefCell::new(Box::new(choose)),
            remaining: Cell::new(100_000),
        }));
        clock.control(control);
        clock.start();
        clock
    }

    pub fn stale_rejections(&self) -> usize {
        self.remote.borrow().stale_rejections
    }

    pub fn heads(&self) -> Result<Vec<Value>> {
        self.remote.borrow().heads()
    }
}

impl Device {
    pub fn awaiting_scan(&self, path: &str, hash: &str) -> bool {
        self.session.engine.awaiting_scan(path, hash)
    }

    pub fn included(&self, path: &str) -> bool {
        self.session.selection.rules.included(path)
    }

    pub fn faults(&self) -> &Faults {
        &self.clock.1
    }
    pub fn remote_cursor(&self) -> u64 {
        self.remote.borrow().cursor
    }
    pub fn invalidate_file_rules(&self) {
        self.session.engine.invalidate_file_rules();
    }
    pub fn retry_pending(&self) -> bool {
        self.session.retry_pending()
    }
    pub fn prefer_remote(&self, enabled: bool) {
        self.session.prefer_remote.set(enabled);
    }
    pub fn next_watch_timer(&self) -> Option<(Timer, f64)> {
        if self.session.watching.get() {
            self.session.timers.next()
        } else {
            None
        }
    }
    pub async fn stop_watching(&self) -> Result<()> {
        self.session.watching.set(false);
        self.session.engine.stop_watching(self).await
    }

    /// Probe server state without handing out the API worker or its credentials.
    pub fn probe_transfer(&self, request: &WireRequest) -> Result<()> {
        self.remote
            .borrow()
            .engine
            .as_ref()
            .ok_or("missing server")?
            .http(self.peer, request, None)
            .map(drop)
    }

    pub fn probe_commit(&self, mutation: Value) -> Result<Value> {
        self.remote
            .borrow()
            .engine
            .as_ref()
            .ok_or("missing server")?
            .call(
                self.peer,
                json!({"op":"commit","data":{"mutations":[mutation]}}),
            )
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Boundary {
    Download,
    Published(&'static str),
    Listing,
    NextPage,
    Reading,
    ReadComplete,
    BeforeLocalCommit,
    AfterLocalCommit,
    Upload,
    Uploaded,
    Commit,
}

impl Faults {
    pub(crate) async fn published(&self, path: &str) {
        if let Some(at @ Boundary::Published(name)) = self.pause_at.get()
            && path == name
        {
            self.pause(at).await;
        }
    }

    pub(crate) async fn pause(&self, at: Boundary) {
        if self.pause_at.get() == Some(at) {
            self.pause_at.take();
            let mut first = true;
            poll_fn(|cx| {
                if std::mem::take(&mut first) {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                } else {
                    Poll::Ready(())
                }
            })
            .await
        }
    }
}

// Arm the marker only while polling the chosen future. A sibling task
// sharing this clock cannot consume it, even when the waiter is dropped.
struct Marker<'a>(&'a Cell<Option<Boundary>>);

impl Drop for Marker<'_> {
    fn drop(&mut self) {
        self.0.take();
    }
}

impl Device {
    pub async fn until<T>(
        &self,
        at: Boundary,
        mut work: Pin<&mut impl Future<Output = Result<T>>>,
    ) -> Result<()> {
        let marker = &self.clock.1.pause_at;
        poll_fn(|cx| {
            if marker.get().is_some() {
                return Poll::Ready(Err("another boundary is active on this device".into()));
            }
            marker.set(Some(at));
            let _guard = Marker(marker);
            let progress = work.as_mut().poll(cx);
            if marker.get().is_none() && progress.is_pending() {
                return Poll::Ready(Ok(()));
            }
            progress
                .map(|result| result.and(Err(format!("operation finished before {at:?}").into())))
        })
        .await
    }
}
