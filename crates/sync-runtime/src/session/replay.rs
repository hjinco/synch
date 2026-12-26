use super::{FileHost, FileOperation};
use crate::recovery::ReplayGate;
use std::{cell::OnceCell, rc::Rc};
/// Owned by the running session. Dropping it after shutdown releases cached
/// ciphertext even when the caller keeps the closed runtime to retrieve its store.
pub(crate) struct SessionResources<C, E> {
    retry: OnceCell<Rc<C>>,
    replay: ReplayGate<Rc<Replay<E>>>,
}

impl<C, E> Default for SessionResources<C, E> {
    fn default() -> Self {
        Self {
            retry: OnceCell::new(),
            replay: ReplayGate::default(),
        }
    }
}

impl<C, E> SessionResources<C, E> {
    pub fn retry_cache<F>(&self, create: impl FnOnce() -> Result<C, F>) -> Result<Rc<C>, F> {
        if let Some(cache) = self.retry.get() {
            return Ok(cache.clone());
        }
        let cache = Rc::new(create()?);
        Ok(self.retry.get_or_init(|| cache).clone())
    }
}

// The producer owns the first ticket until it publishes the result. Dropping
// a waiter only releases its own ticket and cannot cancel the shared recovery.
struct Replay<E> {
    done: crate::driver::queue::SerialQueue,
    result: OnceCell<Result<(), E>>,
}

impl<C, E: Clone + 'static> SessionResources<C, E> {
    pub fn invalidate_replay<H>(&self, operation: &FileOperation<H>) {
        self.replay.invalidate(operation.version.epoch);
    }

    /// Join replay only for this attachment. The executor schedules the work
    /// independently so a caller leaving early cannot cancel another waiter.
    pub async fn replay<H: FileHost<Error = E> + 'static>(
        &self,
        operation: &FileOperation<H>,
        work: impl AsyncFnOnce(FileOperation<H>) -> Result<bool, H::Error> + 'static,
        executor: &impl sync_platform::Executor,
    ) -> Result<(), H::Error> {
        operation.check("local work")?;
        let admitted = operation.clone();
        let pending = self.replay.start(
            operation.version.epoch,
            async move {
                admitted
                    .checked("local work", async || work(admitted.clone()).await)
                    .await
            },
            |work| {
                let replay = Rc::new(Replay {
                    done: Default::default(),
                    result: OnceCell::new(),
                });
                let ticket = replay.done.reserve();
                let producer = replay.clone();
                // The last waiter may disappear before the journal write finishes.
                // Keep the store attached until the producer itself exits.
                let scheduler = &operation.host.session_state().scheduler;
                executor.spawn(scheduler.track_session(async move {
                    let _ = producer.result.set(work.await);
                    drop(ticket);
                }));
                replay
            },
        );
        pending.done.reserve().wait().await;
        pending
            .result
            .get()
            .expect("replay finished before releasing its ticket")
            .clone()?;
        operation.check("local work")
    }
}
