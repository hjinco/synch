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

/// Open the platform journal only when this task wins replay admission.
pub trait JournalSource<T, H: FileHost>: 'static {
    type Owners: crate::coordinator::Store<Error = H::Error>;
    type Journal<'a>: crate::recovery::host::Host<Error = H::Error>
    where
        H: 'a;
    fn owners(host: &H, store: &T) -> Self::Owners;
    fn open<'a>(
        self,
        store: T,
        policy: &'a FileOperation<H>,
        check: crate::pull::Check<'a, H::Error>,
    ) -> Result<Self::Journal<'a>, H::Error>;
}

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

    pub async fn replay_writes<
        T: 'static,
        H: FileHost<Error = S::Error> + 'static,
        J: JournalSource<T, H>,
    >(
        &self,
        operation: &FileOperation<H>,
        source: J,
        store: T,
        state: crate::coordinator::Coordinator,
    ) -> Result<(), S::Error> {
        self.replay(operation, async move |policy| {
            let owners = J::owners(&policy.host, &store);
            let check = |phase: &str| policy.check(phase);
            let journals =
                crate::recovery::host::Journals::new(source.open(store, &policy, &check)?);
            crate::recovery::recover(&state, &owners, &&journals).await
        })
        .await
    }

    pub fn retry_cache(&self) -> Result<Rc<RetryCache<B, S::Error>>, S::Error> {
        self.resources
            .retry_cache(|| self.budget.create_retry_cache())
    }
}
