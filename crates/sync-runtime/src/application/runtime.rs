use crate::{
    SessionStore,
    coordinator::Coordinator,
    operations::{FileOperation, Operations, PullMode, ScanHost, queue_scan},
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

pub(super) const PENDING_CHANGES: &str = "Pull-only sync requires a read-only replica with no pending local changes. \
    Use a fresh backup directory or resolve the pending changes with `synch sync` first.";

/// Platform operations for a one-shot replica. The runtime owns admission,
/// mutation checks, cursor validation and the lifetime of the isolated socket.
#[allow(async_fn_in_trait)]
pub trait Replica<T>: Isolated {
    type Workspace: Workspace<Error = Self::Error>;

    /// A v2-only workspace must never decode a v3 listing.
    async fn pull_v3(
        &self,
        _attachment: &crate::operations::Attachment<T>,
        _rules: crate::operations::FileVersion,
        _socket: Self::Socket,
    ) -> Result<(), Self::Error> {
        Err(Self::Socket::protocol_error())
    }

    /// Keep platform resources and progress reporting alive until the pull finishes.
    async fn with_workspace(
        &self,
        attachment: &crate::operations::Attachment<T>,
        rules: crate::operations::FileVersion,
        socket: Self::Socket,
        work: impl AsyncFnOnce(
            &Self::Workspace,
            Options,
            crate::pull::Check<'_, Self::Error>,
        ) -> Result<(), Self::Error>,
    ) -> Result<(), Self::Error>;
}

pub trait SessionHost<S: Socket>:
    Host<Socket = S, Error = S::Error> + scheduler::Runtime<Error = S::Error>
{
    type Abort: Abort;
    fn invalidate_stages(&self) {}
    fn close_stages(&self) {}
    fn lifetimes(&self) -> &Lifetimes<S, Self::Abort>;
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn attached(&self) -> Option<crate::operations::Attachment<T>> {
        self.store
            .borrow()
            .clone()
            .map(|(store, state)| crate::operations::Attachment {
                store,
                state,
                watch: self.core.scheduler.watch_store(),
            })
    }

    pub(crate) fn attachment(&self) -> Result<crate::operations::Attachment<T>, S::Error> {
        self.attached().ok_or_else(T::missing)
    }

    /// A detach and reattach of the same object also invalidates an outstanding read.
    pub async fn read_attached<V>(
        &self,
        read: impl AsyncFnOnce(T) -> Result<V, S::Error>,
    ) -> Result<Option<V>, S::Error> {
        let Some(attachment) = self.attached() else {
            return Ok(None);
        };
        attachment
            .watch
            .during(T::changed, async || read(attachment.store).await)
            .await
            .map(Some)
    }

    pub async fn entry_id_for_path(&self, path: String) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            sync_vault_store::entry_id_for_path(store.tables(), path)
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::flatten)
    }

    /// Resolve open documents in display order. Missing or unreadable documents
    /// must not suppress presence for other panes.
    pub async fn presence_entry_ids(
        &self,
        host: &impl crate::operations::Runtime<Error = S::Error>,
        paths: Vec<Option<String>>,
    ) -> Result<Vec<Option<String>>, S::Error> {
        // Keep the active pane's slot even if the path is invalid or excluded.
        let mut result = vec![None; paths.len()];
        let Some(attachment) = self.attached() else {
            return Ok(result);
        };
        let rules = attachment.watch.call(T::changed, || host.current_rules())?;
        let (indices, paths): (Vec<_>, Vec<_>) = paths
            .into_iter()
            .enumerate()
            .filter_map(|(index, path)| {
                let path = path?;
                rules
                    .rules
                    .select(&path, false)
                    .included
                    .then_some((index, path))
            })
            .unzip();
        if paths.is_empty() {
            return Ok(result);
        }

        let tables = attachment.store.tables();
        let mut ids = Vec::with_capacity(paths.len());
        // Bound the number of full records decoded at once. The watch limit
        // applies to distinct IDs, so missing paths must not consume it.
        for batch in paths.chunks(100) {
            attachment.watch.check(T::changed)?;
            match sync_vault_store::entry_ids_for_paths(tables, batch).await {
                Ok(found) => ids.extend(found),
                Err(_) if batch.len() == 1 => ids.push(None),
                Err(_) => {
                    // A single malformed record can invalidate the entire batch.
                    for path in batch {
                        attachment.watch.check(T::changed)?;
                        let id = sync_vault_store::entry_id_for_path(tables, path.clone()).await;
                        ids.push(id.ok().flatten());
                    }
                }
            }
        }

        let current = attachment.watch.call(T::changed, || host.current_rules())?;
        let unchanged = Rc::ptr_eq(&rules, &current);
        for ((index, path), id) in indices.into_iter().zip(paths).zip(ids) {
            if unchanged || current.rules.select(&path, false).included {
                result[index] = id;
            }
        }
        Ok(result)
    }

    pub async fn path_for_entry(&self, id: String) -> Result<Option<String>, S::Error> {
        self.path_for_entry_if(id, |_| Ok(true)).await
    }

    /// The settings callback can itself replace the store. Check the attachment
    /// after filtering, just as we do after reading the entry.
    pub async fn path_for_entry_if(
        &self,
        id: String,
        include: impl FnOnce(&str) -> Result<bool, S::Error>,
    ) -> Result<Option<String>, S::Error> {
        self.read_attached(async move |store| {
            let path = sync_vault_store::path_for_entry(store.tables(), id)
                .await
                .map_err(Into::into)?;
            match path {
                Some(path) if include(&path)? => Ok(Some(path)),
                _ => Ok(None),
            }
        })
        .await
        .map(Option::flatten)
    }

    pub async fn has_pending_mutations(&self) -> Result<bool, S::Error> {
        self.read_attached(async |store| {
            sync_vault_store::has_pending(store.tables())
                .await
                .map_err(Into::into)
        })
        .await
        .map(Option::unwrap_or_default)
    }

    pub(crate) async fn pull<
        R: ScanHost<FileStore = T, Error = S::Error>,
        I: Workspace<Error = S::Error>,
        B: std::borrow::Borrow<I>,
    >(
        &self,
        host: &R,
        attachment: crate::operations::Attachment<T>,
        mode: PullMode,
        open: impl FnOnce(T, FileOperation<R>) -> (B, Options),
    ) -> Result<(), S::Error> {
        self.core.pull(host, attachment, mode, open).await
    }

    pub(crate) async fn push<
        R: ScanHost<FileStore = T, Error = S::Error>,
        H: crate::push::adapter::Host<Error = S::Error>,
    >(
        &self,
        host: &R,
        attachment: crate::operations::Attachment<T>,
        batch: crate::push::adapter::Batch<'_, S::Error>,
        authorize: impl AsyncFnOnce() -> Result<String, S::Error>,
        open: impl FnOnce(T, FileOperation<R>, String) -> Result<H, S::Error>,
    ) -> Result<crate::push::service::PushResult, S::Error> {
        let changed = || host.store_changed("push");
        let watch = &attachment.watch;
        self.core.ensure_transfer_scan(host, watch, "push").await?;
        watch
            .during(changed, async || host.replay_files(&attachment).await)
            .await?;
        let policy = attachment.file_operation(host, "push")?;
        if !self.core.scanned() {
            return Err(host.changed());
        }
        (batch.report)(crate::push::progress::Progress::default().snapshot())?;
        let (vault, cursor) = policy
            .prepare_push(authorize, async || attachment.store.cursor().await)
            .await?;
        let io = watch.call(changed, || {
            open(attachment.store.clone(), policy.clone(), vault.clone())
        })?;
        self.uploads
            .drain(
                io,
                cursor,
                batch,
                crate::push::adapter::Session {
                    state: attachment.state,
                    store: attachment.store,
                    vault,
                },
                policy,
                async || queue_scan(host.clone())?.await.map(drop),
            )
            .await
    }
}

/// One session owns its queues and socket across starts, stops and store changes.
/// An attached store stays with the session until close or disposal.
pub struct SyncRuntime<S: Socket, T> {
    pub(crate) session: super::Session<S::Error>,
    pub(crate) core: Operations,
    uploads: crate::push::adapter::Uploads,
    pub(crate) links: Connections<S>,
    pub(crate) activities: RefCell<super::activity::Activities>,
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
            store: RefCell::new(None),
        }
    }
}

impl<S: Socket, T> SyncRuntime<S, T> {
    pub(crate) fn set_store(&self, store: T, coordinator: Coordinator) {
        let changed = !self
            .coordinator()
            .is_some_and(|current| current.same_store(&coordinator));
        self.store.replace(Some((store, coordinator)));
        if changed {
            self.change_store();
        }
    }

    pub fn active_protocol(&self) -> Option<crate::realtime::SyncProtocol> {
        Some(self.links.session()?.negotiated().ok()?.protocol)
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
        self.activities.borrow_mut().invalidate();
        self.core.change_store();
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
        let watch = scheduler.watch_store();
        let attachment = self.attached();
        let rules = self.core.file_version();
        Ok(scheduler.drains.submit(move || async move {
            lease.check_open().map_err(I::invalid)?;
            check_session::<I>(&watch)?;
            let attachment =
                attachment.ok_or_else(|| I::invalid("Sync store is not initialized."))?;
            let pending = sync_vault_store::has_local_changes(attachment.store.tables())
                .await
                .map_err(Into::into)?;
            check_session::<I>(&attachment.watch)?;
            if pending {
                return Err(I::invalid(PENDING_CHANGES));
            }
            lease.check_open().map_err(I::invalid)?;
            isolated(
                &io,
                &attachment.watch,
                async || attachment.store.cursor().await,
                true,
                async |socket| {
                    if socket.negotiated()?.protocol == crate::realtime::SyncProtocol::V3 {
                        return Box::pin(io.pull_v3(&attachment, rules, socket)).await;
                    }
                    io.with_workspace(
                        &attachment,
                        rules,
                        socket,
                        async |workspace, mut options, check| {
                            check_session::<I>(&watch)?;
                            options.read_only = true;
                            PullService::guarded(
                                attachment.state.clone(),
                                workspace,
                                options,
                                check,
                            )
                            .pull_once()
                            .await?;
                            check_session::<I>(&watch)
                        },
                    )
                    .await
                },
            )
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

    pub(crate) async fn resume(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.links.resume(&self.core.scheduler, host).await?;
        self.core.scheduler.refresh_polling(host);
        Ok(())
    }

    pub async fn apply_policy(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core
            .scheduler
            .track_session(async {
                if self.links.policy(&self.core.scheduler, host).await? {
                    self.core.scheduler.run_scheduled(host).await?;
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
    ) -> Result<O, S::Error>
    where
        T: SessionStore<Error = S::Error>,
    {
        let scheduler = &self.core.scheduler;
        scheduler
            .track_session(async {
                let shared = scheduler
                    .schedule
                    .borrow()
                    .shared_session()
                    .map_err(H::invalid)?;
                let attachment = self.attachment()?;
                if !shared {
                    let io = open(host.lifetimes().history());
                    return scheduler
                        .sockets
                        .submit(move || async move {
                            isolated(
                                &io,
                                &attachment.watch,
                                async || attachment.store.cursor().await,
                                false,
                                work,
                            )
                            .await
                        })
                        .await;
                }
                let socket = self.links.shared_socket(scheduler, host).await?;
                attachment
                    .watch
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
        // A replica exclusively owns the transfer stages until its lease
        // ends. Only shutdown closes them and cancels the replica socket.
        if !self.core.scheduler.schedule.borrow().read_only() {
            host.invalidate_stages();
        }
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
        D: sync_resources::transfer::Host,
        R: AsyncFnOnce() -> Result<(), S::Error>,
    >(
        self: Rc<Self>,
        host: H,
        transfers: sync_resources::transfer::Driver<D>,
        release: R,
    ) -> impl Future<Output = Result<(), S::Error>> + use<S, T, H, D, R> {
        self.activities.borrow_mut().invalidate();
        let runtime = self.clone();
        self.core.scheduler.shutdown(
            move || {
                // Admission is closed before any rejection or socket callback
                // can reenter. Cancel sockets immediately, even with active I/O.
                host.close_stages();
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
            Timer::Poll => {
                scheduler
                    .track_session(scheduler.poll_sources(host, async || {
                        let watch = scheduler.watch_store();
                        Self::scan_files(host, &watch).await.map(Into::into)
                    }))
                    .await
            }
        }
        Ok(())
    }
}
