use crate::{
    SessionStore,
    coordinator::Coordinator,
    operations::{FileHost, FileOperation, FileSelection, Operations, PullMode},
    pull::{Options, PullService, Workspace},
    scheduler::{
        self, Tick, Timer,
        connection::{
            Abort, Connections, Host, Isolated, Lifetime, Lifetimes, Socket, check_session,
            isolated,
        },
        lifecycle::ReadOnly,
    },
};
use std::{cell::RefCell, rc::Rc};

const PENDING_CHANGES: &str = "Pull-only sync requires a read-only replica with no pending local changes. \
    Use a fresh backup directory or resolve the pending changes with `synch sync` first.";

/// Platform operations for a one-shot replica. The runtime owns admission,
/// mutation checks, cursor validation and the lifetime of the isolated socket.
#[allow(async_fn_in_trait)]
pub trait Replica<T>: Isolated {
    type Workspace: Workspace<Error = Self::Error>;

    /// Keep platform resources and progress reporting alive until the pull finishes.
    async fn with_workspace(
        &self,
        store: T,
        socket: Self::Socket,
        work: impl AsyncFnOnce(
            &Self::Workspace,
            Options,
            crate::pull::Check<'_, Self::Error>,
        ) -> Result<(), Self::Error>,
    ) -> Result<(), Self::Error>;
}

pub trait SessionHost<S: Socket>:
    Host<Socket = S, Error = S::Error> + scheduler::Runtime<Error = S::Error, Session = S>
{
    type Abort: Abort;
    fn lifetimes(&self) -> &Lifetimes<S, Self::Abort>;
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub(super) fn attached(&self) -> Option<(T, Coordinator)> {
        self.store.borrow().clone()
    }

    pub(super) fn attachment(&self) -> Result<(T, Coordinator), S::Error> {
        self.attached().ok_or_else(T::missing)
    }

    /// A detach and reattach of the same object also invalidates an outstanding read.
    pub async fn read_attached<V>(
        &self,
        read: impl AsyncFnOnce(T) -> Result<V, S::Error>,
    ) -> Result<Option<V>, S::Error> {
        let Some(store) = self.store() else {
            return Ok(None);
        };
        self.core
            .scheduler
            .watch_store()
            .during(T::changed, async || read(store).await)
            .await
            .map(Some)
    }

    pub async fn entry_id_for_path(&self, path: String) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            crate::store::entry_id_for_path(store.tables(), path)
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::flatten)
    }

    pub async fn path_for_entry(&self, id: String) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            crate::store::path_for_entry(store.tables(), id)
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::flatten)
    }

    pub async fn has_pending_mutations(&self) -> Result<bool, S::Error> {
        self.read_attached(async |store| {
            crate::store::has_pending(store.tables())
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::unwrap_or_default)
    }

    /// Bind the store before reading host options. A stale path snapshot can
    /// reopen the listing, but every attempt belongs to the same attachment.
    pub async fn scan<R, I, F>(
        &self,
        host: &R,
        prepare: impl FnOnce(T) -> Result<(crate::reconcile::Options, F), S::Error>,
        stale: impl Fn(&S::Error) -> bool,
    ) -> Result<crate::reconcile::Summary, S::Error>
    where
        R: FileHost<Error = S::Error>,
        I: crate::reconcile::Scan<Error = S::Error>,
        F: AsyncFn() -> Result<I, S::Error>,
    {
        let (store, state) = self.attachment()?;
        self.core
            .reconcile(
                &state,
                || host.changed(),
                || host.store_changed("local work"),
                || {
                    let policy = FileOperation::new(host, store.deferred());
                    let (options, open) = prepare(store)?;
                    Ok((options, policy, open))
                },
                stale,
            )
            .await
    }

    pub(crate) async fn pull<
        R: FileHost<Error = S::Error>,
        I: Workspace<Error = S::Error>,
        B: std::borrow::Borrow<I>,
    >(
        &self,
        host: &R,
        mode: PullMode,
        open: impl FnOnce(T, FileOperation<R>) -> (B, Options),
    ) -> Result<(), S::Error> {
        let (store, state) = self.attachment()?;
        self.core.pull(host, state, mode, store, open).await
    }

    pub(crate) async fn push<
        R: FileHost<Error = S::Error>,
        H: crate::push::adapter::Host<Error = S::Error>,
    >(
        &self,
        host: &R,
        batch: crate::push::adapter::Batch<'_, S::Error>,
        authorize: impl AsyncFnOnce() -> Result<String, S::Error>,
        open: impl FnOnce(T, FileOperation<R>, String) -> Result<H, S::Error>,
    ) -> Result<crate::push::service::PushResult, S::Error> {
        let epoch = self.core.scheduler.store_epoch();
        let (store, state) = self.attachment()?;
        self.core.ensure_scanned(host).await?;
        self.core.check_store(host, epoch, "push")?;
        host.recover().await?;
        self.core.check_store(host, epoch, "push")?;
        let deferred = store.deferred();
        self.core.check_store(host, epoch, "push")?;
        if !self.core.scanned() {
            return Err(host.changed());
        }
        let policy = FileOperation::new(host, deferred);
        (batch.report)(crate::push::progress::Progress::default().snapshot())?;
        let (vault, cursor) = policy
            .prepare_push(authorize, async || store.cursor().await)
            .await?;
        let io = open(store.clone(), policy.clone(), vault.clone())?;
        self.core.check_store(host, epoch, "push")?;
        crate::push::adapter::drain(
            io,
            cursor,
            batch,
            crate::push::adapter::Session {
                state,
                store,
                vault,
                uploads: &self.uploads,
            },
            policy,
        )
        .await
    }
}

/// One session owns its queues and socket across starts, stops and store changes.
/// An attached store stays with the session until close or disposal.
pub struct SyncRuntime<S: Socket, T> {
    pub(crate) session: super::Session<S::Error>,
    pub(crate) core: Operations,
    uploads: crate::push::uploads::Uploads,
    pub(crate) links: Connections<S>,
    pub(crate) activities: RefCell<super::activity::Activities>,
    rules: RefCell<Option<(String, Rc<FileSelection>)>>,
    store: RefCell<Option<(T, Coordinator)>>,
}

impl<S: Socket, T> Default for SyncRuntime<S, T> {
    fn default() -> Self {
        Self {
            session: Default::default(),
            core: Operations::default(),
            uploads: Default::default(),
            links: Connections::default(),
            activities: RefCell::default(),
            rules: RefCell::default(),
            store: RefCell::new(None),
        }
    }
}

impl<S: Socket, T> SyncRuntime<S, T> {
    pub(crate) fn set_store(&self, store: T, coordinator: Coordinator) {
        if !self
            .coordinator()
            .is_some_and(|current| current.same_store(&coordinator))
        {
            self.change_store();
        }
        self.store.replace(Some((store, coordinator)));
    }

    pub fn store(&self) -> Option<T>
    where
        T: Clone,
    {
        self.store.borrow().as_ref().map(|(store, _)| store.clone())
    }

    pub(crate) fn coordinator(&self) -> Option<Coordinator> {
        self.store.borrow().as_ref().map(|(_, state)| state.clone())
    }

    pub(crate) fn detach_store(&self) -> Option<T> {
        let Some((store, _)) = self.store.take() else {
            // A close also cancels a first attachment still reading the store.
            self.core.scheduler.change_store();
            return None;
        };
        self.change_store();
        Some(store)
    }

    fn change_store(&self) {
        self.session.invalidate();
        self.core.scheduler.timers.cancel(Timer::Periodic);
        self.activities.borrow_mut().invalidate();
        self.core.change_store();
    }

    // Settings can change in place. Cache the parsed snapshot by value.
    pub fn rules(&self, key: String) -> Result<Rc<FileSelection>, serde_json::Error> {
        if let Some((previous, rules)) = self.rules.borrow().as_ref()
            && previous == &key
        {
            return Ok(rules.clone());
        }
        let rules = Rc::new(FileSelection::new(serde_json::from_str(&key)?));
        self.rules.replace(Some((key, rules.clone())));
        Ok(rules)
    }

    /// Reserve synchronously so another caller cannot start a session before
    /// the executor polls the first store read. Dropping the future releases the slot.
    pub fn pull_only<I: Replica<T, Socket = S, Error = S::Error>>(
        &self,
        io: I,
    ) -> Result<impl Future<Output = Result<(), S::Error>> + use<S, T, I>, S::Error>
    where
        T: SessionStore<Error = S::Error>,
    {
        let scheduler = &self.core.scheduler;
        let busy = self.links.connecting() || scheduler.sockets.busy() || scheduler.sync_busy();
        let lease = ReadOnly::reserve(scheduler.schedule.clone(), busy).map_err(I::invalid)?;
        let attachment = self.store.borrow().clone();
        let watch = scheduler.watch_store();
        Ok(scheduler.drains.submit(move || async move {
            lease.check_open().map_err(I::invalid)?;
            check_session::<I>(&watch)?;
            let (store, coordinator) =
                attachment.ok_or_else(|| I::invalid("Sync store is not initialized."))?;
            if crate::store::has_local_changes(store.tables())
                .await
                .map_err(Into::into)?
            {
                return Err(I::invalid(PENDING_CHANGES));
            }
            lease.check_open().map_err(I::invalid)?;
            isolated(&io, &watch, true, async |socket| {
                io.with_workspace(store, socket, async |workspace, mut options, check| {
                    check_session::<I>(&watch)?;
                    options.read_only = true;
                    PullService::guarded(coordinator, workspace, options, check)
                        .pull_once()
                        .await?;
                    check_session::<I>(&watch)
                })
                .await
            })
            .await
        }))
    }

    pub async fn start<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        let started = self
            .core
            .scheduler
            .schedule
            .borrow_mut()
            .start()
            .map_err(H::invalid)?;
        if started {
            self.links.ensure(&self.core.scheduler, host).await?;
        }
        self.core.scheduler.refresh_polling(host);
        Ok(started)
    }

    pub async fn resume(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.links.resume(&self.core.scheduler, host).await?;
        self.core.scheduler.refresh_polling(host);
        Ok(())
    }

    pub async fn apply_policy(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core
            .scheduler
            .track_session(async {
                if self.links.policy(&self.core.scheduler, host).await? {
                    self.core.scheduler.run_sync(host, false).await?;
                }
                Ok(())
            })
            .await
    }

    /// A paused read keeps its place and cancellation lifetime even if auto
    /// sync starts before it reaches the front of the socket queue.
    pub async fn with_history<H: SessionHost<S>, I: Isolated<Socket = S, Error = S::Error>, O>(
        &self,
        host: &H,
        open: impl FnOnce(Rc<Lifetime<S, H::Abort>>) -> I,
        work: impl AsyncFnOnce(S) -> Result<O, S::Error>,
    ) -> Result<O, S::Error> {
        let scheduler = &self.core.scheduler;
        scheduler
            .track_session(async {
                let store = scheduler.watch_store();
                let shared = scheduler
                    .schedule
                    .borrow()
                    .shared_session()
                    .map_err(H::invalid)?;
                if !shared {
                    let io = open(host.lifetimes().history());
                    return scheduler
                        .sockets
                        .submit(move || async move { isolated(&io, &store, false, work).await })
                        .await;
                }
                let socket = self.links.shared_socket(scheduler, host).await?;
                store
                    .during(
                        || H::invalid(crate::scheduler::SESSION_STORE_CHANGED),
                        async || work(socket).await,
                    )
                    .await
            })
            .await
    }

    /// Detach needs the live connection even when sync was paused. Cancel
    /// isolated history first so its socket can yield the device queue.
    pub async fn detach_remote<H: SessionHost<S>>(
        &self,
        host: &H,
        send: impl AsyncFnOnce(S) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        self.core
            .scheduler
            .track_session(async {
                host.lifetimes().cancel_history();
                send(self.links.shared_socket(&self.core.scheduler, host).await?).await
            })
            .await
    }

    pub fn stop<H: SessionHost<S>>(&self, host: &H, all: bool) -> Result<(), S::Error> {
        self.session.invalidate();
        self.core.scheduler.stop_sync();
        if all {
            host.lifetimes().cancel_history();
        }
        self.links.stop(host)
    }

    pub fn stop_if_active<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        if !self.core.scheduler.active() {
            return Ok(false);
        }
        self.stop(host, true)?;
        Ok(true)
    }

    pub fn shutdown<
        H: SessionHost<S>,
        D: crate::transfer::Host,
        R: AsyncFnOnce() -> Result<(), S::Error>,
    >(
        self: Rc<Self>,
        host: H,
        transfers: crate::transfer::Driver<D>,
        release: R,
    ) -> impl Future<Output = Result<(), S::Error>> + use<S, T, H, D, R> {
        self.activities.borrow_mut().invalidate();
        let runtime = self.clone();
        self.core.scheduler.shutdown(
            move || {
                // Admission is closed before any rejection or socket callback
                // can reenter. Cancel sockets immediately, even with active I/O.
                let drained = transfers.close();
                host.lifetimes().cancel_replica();
                let stopped = runtime.stop(&host, true);
                async move {
                    drained.await;
                    stopped
                }
            },
            release,
        )
    }

    pub async fn tick<H: super::ApplicationHost<S>>(
        &self,
        host: &H,
        tick: Tick,
    ) -> Result<(), S::Error>
    where
        T: SessionStore<Error = S::Error>,
    {
        let Some(timer) = self.core.scheduler.timers.accept(tick) else {
            return Ok(());
        };
        let scheduler = &self.core.scheduler;
        match timer {
            Timer::Periodic => self.periodic_cycle(host).await?,
            Timer::Push => scheduler.push_due(host).await?,
            Timer::SyncRetry => scheduler.retry_due(host).await?,
            Timer::Reconnect => self.links.ensure(scheduler, host).await?,
            Timer::Poll => scheduler.track_session(scheduler.poll_sources(host)).await,
        }
        Ok(())
    }
}
