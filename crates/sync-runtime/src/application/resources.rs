//! Resources retained only while a session is open. The engine can outlive
//! them so callers can still retrieve the detached store after shutdown.
use crate::{
    memory::{ByteBudget, RetryCache},
    operations::{FileHost, FileOperation, SessionResources},
    scheduler::connection::{Abort, Lifetimes, Socket},
    transfer,
};
use std::rc::Rc;
use sync_platform::Bytes;

pub struct LiveSession<S: Socket, A: Abort, D: transfer::Host, B> {
    pub budget: ByteBudget<B, S::Error>,
    pub transfers: transfer::Driver<D>,
    pub connections: Lifetimes<S, A>,
    executor: D,
    resources: SessionResources<RetryCache<B, S::Error>, S::Error>,
}

impl<S: Socket, A: Abort, D: transfer::Host<Error = S::Error>, B: Bytes + Clone>
    LiveSession<S, A, D, B>
where
    S::Error: 'static,
{
    pub fn open(budget: ByteBudget<B, S::Error>, driver: D) -> Result<Rc<Self>, S::Error> {
        budget.check()?;
        Ok(Rc::new(Self {
            budget,
            transfers: transfer::Driver::new(driver.clone()),
            executor: driver,
            connections: Default::default(),
            resources: Default::default(),
        }))
    }

    pub fn invalidate_replay<H>(&self, operation: &FileOperation<H>) {
        self.resources.invalidate_replay(operation)
    }

    pub async fn replay<H: FileHost<Error = S::Error> + 'static>(
        &self,
        operation: &FileOperation<H>,
        work: impl AsyncFnOnce(FileOperation<H>) -> Result<bool, S::Error> + 'static,
    ) -> Result<(), S::Error> {
        self.resources.replay(operation, work, &self.executor).await
    }

    pub fn retry_cache(&self) -> Result<Rc<RetryCache<B, S::Error>>, S::Error> {
        self.resources
            .retry_cache(|| self.budget.create_retry_cache())
    }
}
