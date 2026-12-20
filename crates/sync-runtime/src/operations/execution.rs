use super::{Operations, Runtime};
use crate::{
    pull::SelectionCheck,
    recovery::ReplayGate,
    rules::{Exclusion, Selection},
};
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
    done: crate::scheduler::queue::SerialQueue,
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
                let scheduler = &operation.host.operations().scheduler;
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

/// The store and path locks captured in one turn, before consulting host callbacks.
/// Detaching even the same store invalidates this handle's authority to write.
#[derive(Clone)]
pub struct Attachment<T> {
    pub(crate) store: T,
    pub(crate) state: crate::coordinator::Coordinator,
    pub(crate) watch: crate::scheduler::StoreWatch,
}

impl<T> Attachment<T> {
    pub(crate) fn file_operation<H: FileHost>(
        &self,
        host: &H,
        phase: &str,
    ) -> Result<FileOperation<H>, H::Error>
    where
        T: crate::SessionStore<Error = H::Error>,
    {
        self.files_at(host, host.operations().file_version(), phase)
    }

    /// Bind an admission made before a queued socket handshake. Reading host settings
    /// can synchronously replace the store or invalidate the selection.
    pub(crate) fn files_at<H: FileHost>(
        &self,
        host: &H,
        version: super::FileVersion,
        phase: &str,
    ) -> Result<FileOperation<H>, H::Error>
    where
        T: crate::SessionStore<Error = H::Error>,
    {
        self.watch.check(|| host.store_changed(phase))?;
        version.check_host(host, phase)?;
        let operation = FileOperation::at_version(host, version, self.store.deferred());
        operation.check(phase)?;
        Ok(operation)
    }
}

#[allow(async_fn_in_trait)]
pub trait FileHost: Runtime + Clone {
    type Resolver;
    fn operations(&self) -> &Operations;
    fn resolver(&self) -> Option<Self::Resolver>;
    async fn resolve(resolver: Self::Resolver, path: &str) -> Result<String, Self::Error>;
}

/// A store attachment stays fixed throughout an operation. Settings are read
/// live, but invalidation also cancels work already prepared under older rules.
#[derive(Clone)]
pub struct FileOperation<H> {
    pub host: H,
    version: super::FileVersion,
    deferred: bool,
}

impl<H: FileHost> FileOperation<H> {
    #[cfg(test)]
    pub(crate) fn new(host: &H, deferred: bool) -> Self {
        Self::at_version(host, host.operations().file_version(), deferred)
    }
    pub(crate) fn at_version(host: &H, version: super::FileVersion, deferred: bool) -> Self {
        Self {
            host: host.clone(),
            version,
            deferred,
        }
    }

    pub fn tracks_deferred(&self) -> bool {
        self.deferred
    }

    pub(crate) fn selection(&self) -> SelectionCheck<(u64, u32)> {
        // Before the first explicit invalidation the host may change rules silently.
        let key = (self.version.rules != 0).then_some((self.version.epoch, self.version.rules));
        self.host.operations().selection.begin(key)
    }

    pub fn select(&self, path: &str, deleted: bool) -> Result<Selection, H::Error> {
        Ok(self.host.current_rules()?.rules.select(path, deleted))
    }

    pub fn device(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.deferred && self.host.current_rules()?.rules.excluded_by_device(path))
    }

    pub fn exceeds_max_file_size(&self, size_bytes: u64) -> Result<bool, H::Error> {
        Ok(self
            .host
            .current_rules()?
            .rules
            .file_rules
            .exceeds_max_file_size(size_bytes))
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
        super::FileSelection::resolve_alias(
            name,
            || self.host.current_rules(),
            async || H::resolve(resolve, name).await,
        )
        .await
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

    pub fn check(&self, operation: &str) -> Result<(), H::Error> {
        self.version.check_host(&self.host, operation)
    }

    pub fn upload(&self, path: &str) -> Result<(), H::Error> {
        if self.excludes_upload(path)? {
            return Err(self.host.changed());
        }
        // Reading live settings can call back into the runtime.
        self.check("push")
    }

    pub(crate) async fn checked<T>(
        &self,
        operation: &str,
        work: impl AsyncFnOnce() -> Result<T, H::Error>,
    ) -> Result<T, H::Error> {
        self.check(operation)?;
        let value = work().await?;
        self.check(operation)?;
        Ok(value)
    }

    pub(crate) async fn prepare_push<V>(
        &self,
        authorize: impl AsyncFnOnce() -> Result<V, H::Error>,
        cursor: impl AsyncFnOnce() -> Result<u64, H::Error>,
    ) -> Result<(V, u64), H::Error> {
        let vault = self.checked("push", authorize).await?;
        let cursor = self.checked("push", cursor).await?;
        Ok((vault, cursor))
    }
}

impl<H: FileHost> crate::reconcile::ScanRules<H::Error> for FileOperation<H> {
    fn managed_config(&self, path: &str) -> Result<bool, H::Error> {
        Ok(matches!(
            self.config_path(path)?,
            crate::rules::ConfigPath::Enabled | crate::rules::ConfigPath::Disabled
        ))
    }
    fn included(&self, path: &str) -> Result<bool, H::Error> {
        let rules = self.host.current_rules()?;
        Ok(rules.rules.included(path)
            && rules.rules.config_path(path) != crate::rules::ConfigPath::Private)
    }
    fn device(&self, path: &str) -> Result<bool, H::Error> {
        self.device(path)
    }
    fn exceeds_max_file_size(&self, size_bytes: u64) -> Result<bool, H::Error> {
        self.exceeds_max_file_size(size_bytes)
    }
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion, H::Error> {
        self.alias(path).await
    }
}

impl<H: FileHost> crate::push::workspace::FilePolicy<H::Error> for FileOperation<H> {
    fn excludes_device(&self, path: &str) -> Result<bool, H::Error> {
        self.excludes_upload(path)
    }
    async fn excludes_alias(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.alias(path).await?.excluded())
    }
    fn check_push(&self) -> Result<(), H::Error> {
        self.check("push")
    }
}

impl<H: FileHost> crate::push::adapter::Policy<H::Error> for FileOperation<H> {
    fn watch_push(&self, generation: u64, admission: &Rc<crate::push::admission::Admission>) {
        self.host
            .operations()
            .scheduler
            .schedule
            .borrow_mut()
            .watch_push(generation, admission);
    }
    fn should_yield(&self, generation: u64) -> bool {
        self.host
            .operations()
            .scheduler
            .schedule
            .borrow()
            .should_yield_push(generation)
    }
    fn check_attachment(&self) -> Result<(), H::Error> {
        self.host
            .operations()
            .check_store(&self.host, self.version.epoch, "push")
    }
    fn admit_upload(&self, path: &str) -> Result<(), H::Error> {
        self.upload(path)
    }
}
