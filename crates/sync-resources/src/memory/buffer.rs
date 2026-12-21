//! An operation can be cancelled while a host still owns its input. Holds
//! protect the grant independently of the handles allowed to start new work.
use super::{ContentReservation, Lease};
use std::{ops::Deref, pin::Pin, rc::Rc};
use sync_platform::Bytes;

/// Cloning a hold shares one charge. A real copy needs a separate hold.
#[derive(Clone, Default)]
#[must_use]
pub struct Hold {
    owner: Option<Rc<dyn Capacity>>,
}

trait Capacity {
    fn bytes(&self) -> u64;
}

struct PinCharge<K: PartialEq, B> {
    lease: Rc<Lease<K, B>>,
    bytes: u64,
    stage: Option<Hold>,
}

impl<K: PartialEq, B> Capacity for PinCharge<K, B> {
    fn bytes(&self) -> u64 {
        self.bytes
    }
}

impl<K: PartialEq, B> Drop for PinCharge<K, B> {
    fn drop(&mut self) {
        if let Some(payload) = self.stage.take() {
            self.lease.end_stage(payload);
        }
        self.lease.unpin(self.bytes);
    }
}

type Cleanup = Pin<Box<dyn Future<Output = ()>>>;

struct Pending<F: Future + Unpin + 'static, S: FnOnce(Cleanup)> {
    job: Option<(F, Hold, Hold, S)>,
}

impl<F: Future + Unpin + 'static, S: FnOnce(Cleanup)> Drop for Pending<F, S> {
    fn drop(&mut self) {
        if let Some((job, hold, permit, spawn)) = self.job.take() {
            spawn(Box::pin(async move {
                drop(job.await);
                drop(hold);
                drop(permit);
            }));
        }
    }
}

// The host interface is shared with standalone, unbudgeted operations.
// Only expose the hold while polling our own future, including reentrant polls.
thread_local! {
    static HOST_HOLD: std::cell::RefCell<Hold> = std::cell::RefCell::default();
}

struct Restore(Hold);

impl Drop for Restore {
    fn drop(&mut self) {
        drop(HOST_HOLD.replace(std::mem::take(&mut self.0)));
    }
}

struct Retained<T>(T);

impl<T> Capacity for Retained<T> {
    fn bytes(&self) -> u64 {
        // Extending a lifetime never authorizes a new allocation.
        0
    }
}

impl Hold {
    /// Retain all contributing payloads across one detached operation.
    pub fn group(holds: Vec<Hold>) -> Self {
        Self::retain(holds)
    }

    /// Keep an operation guard alive until even a detached host call settles.
    pub fn retain<T: 'static>(guard: T) -> Self {
        Self {
            owner: Some(Rc::new(Retained(guard))),
        }
    }

    /// A host promise may outlive the Rust future that started it.
    pub fn current() -> Self {
        HOST_HOLD.with_borrow(Clone::clone)
    }

    /// Bridge calls through shared interfaces that do not take a grant.
    /// Capture current() at submission. Spawned tasks do not inherit it.
    pub async fn scope<F: Future>(&self, work: F) -> F::Output {
        let mut work = std::pin::pin!(work);
        std::future::poll_fn(|cx| {
            let _restore = Restore(HOST_HOLD.replace(self.clone()));
            work.as_mut().poll(cx)
        })
        .await
    }

    /// Finish an async allocation without detaching its existing hold.
    fn attach<T: Bytes>(self, value: T) -> Result<Charged<T>, &'static str> {
        if value.capacity_bytes() > self.owner.as_ref().map_or(0, |owner| owner.bytes()) {
            return Err("Allocation exceeds its declared capacity.");
        }
        Ok(Charged { value, hold: self })
    }

    /// Native workers and JS promises can outlive their callers. Detach only
    /// on cancellation and discard the late result before returning capacity.
    pub fn until<F, S>(self, job: F, spawn: S) -> impl Future<Output = F::Output>
    where
        F: Future + Unpin + 'static,
        S: FnOnce(Cleanup),
    {
        // The host may already be running before the first poll.
        let mut pending = Pending {
            // A worker can own a long-lived payload and a shorter stage permit.
            job: Some((job, self, Self::current(), spawn)),
        };
        async move {
            let result = (&mut pending.job.as_mut().unwrap().0).await;
            pending.job.take();
            result
        }
    }
}

/// Drop the storage before releasing its capacity and waking queued readers.
pub struct Charged<T> {
    value: T,
    hold: Hold,
}

impl<T> Deref for Charged<T> {
    type Target = T;
    fn deref(&self) -> &T {
        &self.value
    }
}

impl<T> Charged<T> {
    pub fn into_parts(self) -> (T, Hold) {
        (self.value, self.hold)
    }
}

impl<B: 'static, E> ContentReservation<B, E> {
    /// Account for a host-owned allocation or scratch space within this grant.
    pub fn hold(&self, bytes: u64) -> Result<Hold, E> {
        self.charge(bytes, None)
    }

    pub(super) fn stage_permit(&self, payload: Hold) -> Result<Hold, E> {
        self.charge(0, Some(payload))
    }

    fn charge(&self, bytes: u64, stage: Option<Hold>) -> Result<Hold, E> {
        self.lease.pin(bytes).map_err(self.budget.invalid)?;
        Ok(Hold {
            owner: Some(Rc::new(PinCharge {
                lease: self.lease.clone(),
                bytes,
                stage,
            })),
        })
    }

    /// Attach an existing host buffer produced inside the reserved window.
    pub fn track<T: Bytes>(&self, value: T) -> Result<Charged<T>, E> {
        let hold = self.hold(value.capacity_bytes())?;
        Ok(Charged { value, hold })
    }

    /// A host read may continue after cancellation. Give it a share of
    /// the same hold, then bind the result to that charge on success.
    pub async fn allocate_async<T: Bytes>(
        &self,
        capacity: u64,
        allocate: impl AsyncFnOnce(Hold) -> Result<T, E>,
    ) -> Result<Charged<T>, E> {
        let hold = self.hold(capacity)?;
        let value = allocate(hold.clone()).await?;
        hold.attach(value).map_err(self.budget.invalid)
    }

    /// Claim space before calling the allocator, including any bridge copy.
    pub fn allocate<T: Bytes>(
        &self,
        capacity: u64,
        allocate: impl FnOnce() -> Result<T, E>,
    ) -> Result<Charged<T>, E> {
        let hold = self.hold(capacity)?;
        let value = allocate()?;
        hold.attach(value).map_err(self.budget.invalid)
    }
}
