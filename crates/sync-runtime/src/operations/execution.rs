use super::{Operations, Runtime};
use crate::{
    diagnostics::activity::{Activities, Kind, Update},
    pull::{Progress, SelectionCheck},
    recovery::ReplayGate,
    rules::{Exclusion, Selection},
};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};

/// Owned by the running session. Dropping it after shutdown releases cached
/// ciphertext even when the caller keeps the closed runtime to retrieve its store.
pub struct SessionResources<C, P> {
    retry: OnceCell<Rc<C>>,
    replay: ReplayGate<P>,
    activities: RefCell<Activities>,
}

impl<C, P> Default for SessionResources<C, P> {
    fn default() -> Self {
        Self {
            retry: OnceCell::new(),
            replay: ReplayGate::default(),
            activities: RefCell::default(),
        }
    }
}

impl<C, P> SessionResources<C, P> {
    pub fn retry_cache<E>(&self, create: impl FnOnce() -> Result<C, E>) -> Result<Rc<C>, E> {
        if let Some(cache) = self.retry.get() {
            return Ok(cache.clone());
        }
        let cache = Rc::new(create()?);
        Ok(self.retry.get_or_init(|| cache).clone())
    }

    pub fn progress(&self, id: u64, progress: Progress) -> Option<Update> {
        self.activities.borrow_mut().report(id, progress)
    }

    pub async fn refresh<T, E>(
        &self,
        ops: &Operations,
        read: impl AsyncFnOnce() -> Result<T, E>,
        publish: impl FnOnce(T) -> Result<(), E>,
    ) -> Result<(), E> {
        let epoch = ops.store_epoch();
        let ticket = self.activities.borrow_mut().refresh();
        let result = read().await;
        if ops.store_epoch() == epoch && self.activities.borrow().can_publish(ticket) {
            publish(result?)?;
        }
        Ok(())
    }

    pub async fn activity<T, E>(
        &self,
        kind: Kind,
        work: impl AsyncFnOnce(u64) -> Result<T, E>,
        publish: impl FnOnce(Option<Update>) -> Result<(), E>,
        refresh: impl AsyncFnOnce() -> Result<(), E>,
    ) -> Result<T, E> {
        let id = self.activities.borrow_mut().begin(kind);
        let result = work(id).await;
        let next = self.activities.borrow_mut().finish(id);
        let handoff = publish(next);
        let refreshed = refresh().await;
        // Finish reporting even on failure. Preserve the original error for retries.
        let value = result?;
        handoff?;
        refreshed?;
        Ok(value)
    }
}

impl<C, P: Clone + 'static> SessionResources<C, P> {
    pub fn invalidate_replay<H>(&self, operation: &FileOperation<H>) {
        self.replay.invalidate(operation.epoch);
    }

    /// Join replay only for this attachment. The executor schedules the work
    /// independently so a caller leaving early cannot cancel another waiter.
    pub async fn replay<H: FileHost + 'static>(
        &self,
        operation: &FileOperation<H>,
        work: impl AsyncFnOnce(FileOperation<H>) -> Result<bool, H::Error> + 'static,
        schedule: impl FnOnce(std::pin::Pin<Box<dyn Future<Output = Result<(), H::Error>>>>) -> P,
        wait: impl AsyncFnOnce(P) -> Result<(), H::Error>,
    ) -> Result<(), H::Error> {
        operation.check("local work")?;
        let admitted = operation.clone();
        let pending = self.replay.start(
            operation.epoch,
            async move {
                admitted
                    .checked("local work", async || work(admitted.clone()).await)
                    .await
            },
            schedule,
        );
        wait(pending).await?;
        operation.check("local work")
    }
}

#[allow(async_fn_in_trait)]
pub trait FileHost: Runtime + Clone {
    type Resolver;
    fn operations(&self) -> &Operations;
    fn fold(path: &str) -> String;
    fn resolver(&self) -> Option<Self::Resolver>;
    async fn resolve(resolver: Self::Resolver, path: &str) -> Result<String, Self::Error>;
}

/// A store attachment stays fixed throughout an operation. Settings are read
/// live, but invalidation also cancels work already prepared under older rules.
#[derive(Clone)]
pub struct FileOperation<H> {
    pub host: H,
    epoch: u64,
    version: u32,
    deferred: bool,
}

impl<H: FileHost> FileOperation<H> {
    pub fn new(host: &H, deferred: bool) -> Self {
        let ops = host.operations();
        Self {
            host: host.clone(),
            epoch: ops.store_epoch(),
            version: ops.version(),
            deferred,
        }
    }

    pub fn selection(&self) -> SelectionCheck<(u64, u32)> {
        // Before the first explicit invalidation the host may change rules silently.
        let key = (self.version != 0).then_some((self.epoch, self.version));
        self.host.operations().selection.begin(key)
    }

    pub fn select(&self, path: &str, deleted: bool) -> Result<Selection, H::Error> {
        Ok(self.host.current_rules()?.rules.select(path, deleted))
    }

    pub fn device(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.deferred && self.select(path, false)?.excluded_by_device)
    }

    pub fn excludes_upload(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self
            .host
            .current_rules()?
            .excludes_upload(path, self.deferred))
    }

    pub async fn alias(&self, name: &str) -> Result<Exclusion, H::Error> {
        let Some(resolve) = self.host.resolver() else {
            return Ok(Exclusion::Rule(false));
        };
        if let Some(excluded) = self.host.current_rules()?.alias_exclusion(name, H::fold) {
            return Ok(Exclusion::Rule(excluded));
        }
        let stored = H::resolve(resolve, name).await?;
        Ok(Exclusion::Storage(!self.select(&stored, false)?.included))
    }

    pub async fn excluded(&self, path: &str) -> Result<Exclusion, H::Error> {
        if self.device(path)? {
            return Ok(Exclusion::Rule(true));
        }
        self.alias(path).await
    }

    pub async fn excludes_recovery(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.excluded(path).await?.excluded() || !self.select(path, false)?.accept_remote)
    }

    pub fn check_store(&self, operation: &str) -> Result<(), H::Error> {
        self.host
            .operations()
            .check_store(&self.host, self.epoch, operation)
    }

    pub fn check(&self, operation: &str) -> Result<(), H::Error> {
        self.check_store(operation)?;
        if self.host.operations().version() != self.version {
            return Err(self.host.changed());
        }
        Ok(())
    }

    pub fn upload(&self, path: &str) -> Result<(), H::Error> {
        if self.excludes_upload(path)? {
            return Err(self.host.changed());
        }
        // Reading live settings can call back into the runtime.
        self.check("push")
    }

    pub async fn checked<T>(
        &self,
        operation: &str,
        work: impl AsyncFnOnce() -> Result<T, H::Error>,
    ) -> Result<T, H::Error> {
        self.check(operation)?;
        let value = work().await?;
        self.check(operation)?;
        Ok(value)
    }

    pub async fn prepare_push<V>(
        &self,
        authorize: impl AsyncFnOnce() -> Result<V, H::Error>,
        cursor: impl AsyncFnOnce() -> Result<u64, H::Error>,
    ) -> Result<(V, u64), H::Error> {
        self.check("push")?;
        let vault = authorize().await?;
        self.check("push")?;
        let cursor = cursor().await?;
        self.check("push")?;
        Ok((vault, cursor))
    }
}
