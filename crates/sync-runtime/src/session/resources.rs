//! Resources retained only while a session is open. The engine can outlive
//! them so callers can still retrieve the detached store after shutdown.
use crate::{
    driver::connection::{Abort, Lifetimes, Socket},
    session::{Attachment, FileHost, FileOperation, SessionResources},
};
use std::rc::Rc;
use sync_platform::Bytes;
use sync_resources::memory::{ByteBudget, CiphertextCache as RetryCache, StageQueue};
use sync_resources::transfer;

/// Maximum ciphertext retained for retries in a single session.
pub const RETRY_CACHE_BYTES: u64 = 8 * 1024 * 1024;

/// Open the platform journal only when this task wins replay admission.
pub trait JournalSource<H: FileHost>: 'static {
    type Store: 'static;

    fn owners(
        host: &H,
        store: &Self::Store,
    ) -> impl crate::execution::coordinator::Store<Error = H::Error>;

    fn open<'a>(
        self,
        store: &'a Self::Store,
        policy: &'a FileOperation<H>,
        check: crate::execution::coordinator::Check<'a, H::Error>,
    ) -> Result<impl crate::recovery::host::Host<Error = H::Error> + 'a, H::Error>;
}

pub struct LiveSession<S: Socket, A: Abort, D: transfer::Host, B> {
    pub budget: ByteBudget<B, S::Error>,
    pub stages: Option<Rc<StageQueue<B, S::Error>>>,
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
            stages: budget.stages().map(Rc::new),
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

    /// Local recovery must use the store and path locks admitted together.
    pub async fn replay_local<H: FileHost<Error = S::Error> + 'static, J: JournalSource<H>>(
        &self,
        host: &H,
        attachment: &Attachment<J::Store>,
        source: J,
    ) -> Result<(), S::Error>
    where
        J::Store: crate::SessionStore<Error = S::Error>,
    {
        let policy = attachment.file_operation(host, "local work")?;
        self.replay_writes(
            &policy,
            source,
            attachment.store.clone(),
            attachment.state.clone(),
        )
        .await
    }

    pub async fn replay_writes<H: FileHost<Error = S::Error> + 'static, J: JournalSource<H>>(
        &self,
        operation: &FileOperation<H>,
        source: J,
        store: J::Store,
        state: crate::execution::coordinator::Coordinator,
    ) -> Result<(), S::Error> {
        self.resources
            .replay(
                operation,
                async move |policy| {
                    let owners = J::owners(&policy.host, &store);
                    let check = |phase: &str| policy.check(phase);
                    let journal = source.open(&store, &policy, &check)?;
                    crate::recovery::recover(&state, &owners, &journal).await
                },
                &self.executor,
            )
            .await
    }

    pub fn retry_cache(&self) -> Result<Rc<RetryCache<B, S::Error>>, S::Error> {
        self.resources
            .retry_cache(|| self.budget.create_cache(RETRY_CACHE_BYTES))
    }
}
