pub mod config;
mod execution;
mod local;
pub use local::{LocalHost, ScanResult};
pub(crate) mod queue;
mod selection;
pub use execution::{FileHost, FileOperation, SessionResources};
pub use selection::FileSelection;

use crate::{coordinator::Coordinator, pull, push::uploads::Uploads, reconcile, rules::PathRules};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

#[derive(Default)]
pub struct Operations {
    pub timers: crate::scheduler::Timers,
    pub event_gate: crate::local::events::EventGate,
    pub schedule: Rc<RefCell<crate::scheduler::Schedule>>,
    pub local: queue::SerialQueue,
    // A device may have only one socket per vault. History holds its place
    // until close. Automatic sync holds it through handshake and initialization.
    pub sockets: queue::SerialQueue,
    pub(crate) drains: queue::SerialQueue,
    session_tasks: queue::SerialQueue,
    pub uploads: Uploads,
    selection: Rc<pull::SelectionCache<(u64, u32)>>,
    store_epoch: Rc<Cell<u64>>,
    version: Cell<u32>,
    scanned: Cell<u32>,
    candidates: RefCell<Rc<config::Candidates>>,
}

pub const SESSION_STORE_CHANGED: &str = "Sync store changed during session.";

/// Queued socket and replica work can outlive the call that reserved it.
/// Retain only the generation counter, never the old store or the runtime.
#[derive(Clone)]
pub struct StoreWatch {
    current: Rc<Cell<u64>>,
    started: u64,
}

impl StoreWatch {
    /// Never publish a successful result to a replacement store. Preserve
    /// transport failures, including the original JavaScript exception.
    pub async fn during<T, E>(
        &self,
        changed: impl Fn() -> E,
        work: impl AsyncFnOnce() -> Result<T, E>,
    ) -> Result<T, E> {
        self.check(&changed)?;
        let value = work().await?;
        self.check(changed)?;
        Ok(value)
    }

    pub fn check<E>(&self, changed: impl FnOnce() -> E) -> Result<(), E> {
        if self.current.get() == self.started {
            Ok(())
        } else {
            Err(changed())
        }
    }
}

impl Operations {
    pub fn watch_store(&self) -> StoreWatch {
        StoreWatch {
            current: self.store_epoch.clone(),
            started: self.store_epoch(),
        }
    }

    pub fn store_epoch(&self) -> u64 {
        self.store_epoch.get()
    }

    pub(crate) fn change_store(&self) {
        self.store_epoch.set(self.store_epoch.get().wrapping_add(1));
        self.selection.invalidate();
        self.candidates.take();
    }

    pub fn version(&self) -> u32 {
        self.version.get()
    }
    pub fn invalidate(&self) {
        self.version.set(self.version.get().wrapping_add(1));
    }
    pub(crate) fn scanned(&self) -> bool {
        self.scanned.get() == self.version()
    }

    fn finish_scan(&self, version: u32, canceled: Vec<(String, String)>) {
        self.candidates.replace(config::Candidates::new(canceled));
        self.scanned.set(version);
    }

    /// A reconnect at the current cursor can still have work from a local
    /// rule change. Check the in-memory restore list before reading markers.
    pub async fn newly_included<R: Runtime>(
        &self,
        host: &R,
        deferred: impl AsyncFnOnce() -> Result<bool, R::Error>,
    ) -> Result<bool, R::Error> {
        if self.pending_config(host)? {
            return Ok(true);
        }
        deferred().await
    }

    pub(crate) fn pending_config<R: Runtime>(&self, host: &R) -> Result<bool, R::Error> {
        let candidates = self.candidates.borrow().clone();
        Ok(!candidates.is_empty() && candidates.pending(&host.current_rules()?.rules))
    }

    async fn after_pull<E>(
        &self,
        rules: &PathRules,
        apply: impl AsyncFnOnce(Vec<String>) -> Result<(), E>,
    ) -> Result<(), E> {
        let batch = self.candidates.borrow().clone();
        batch.restore(rules, apply).await
    }
}

#[derive(PartialEq, Eq)]
pub enum PullMode {
    Scheduled,
    Recover(Vec<String>),
    History,
}

#[allow(async_fn_in_trait)]
pub trait Runtime {
    type Error;
    fn current_rules(&self) -> Result<Rc<FileSelection>, Self::Error>;
    fn changed(&self) -> Self::Error;
    fn store_changed(&self, operation: &str) -> Self::Error;
    async fn scan(&self) -> Result<(), Self::Error>;
    async fn recover(&self) -> Result<(), Self::Error>;
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, Self::Error>;
}

impl Operations {
    pub fn check_store<R: Runtime>(
        &self,
        host: &R,
        epoch: u64,
        operation: &str,
    ) -> Result<(), R::Error> {
        if self.store_epoch() != epoch {
            return Err(host.store_changed(operation));
        }
        Ok(())
    }

    pub async fn reconcile<I: reconcile::Scan>(
        &self,
        state: &Coordinator,
        options: reconcile::Options,
        rules_changed: impl Fn() -> I::Error,
        store_changed: impl Fn() -> I::Error,
        open: impl AsyncFn() -> Result<I, I::Error>,
        changed: impl Fn(&I::Error) -> bool,
    ) -> Result<reconcile::Summary, I::Error> {
        let store = self.store_epoch();
        // Watch before listing files. A failed commit may already have persisted
        // part of the batch, so only rebuild snapshots before the first write.
        let version = self.version();
        let check = || {
            if self.store_epoch() != store {
                return Err(store_changed());
            }
            if self.version() != version {
                return Err(rules_changed());
            }
            Ok(())
        };
        let writing = Cell::new(false);
        let mut summary = crate::coordinator::retry(
            async || {
                check()?;
                let watch = state.watch();
                let io = open().await?;
                check()?;
                reconcile::attempt(&io, options, watch, || {
                    check()?;
                    writing.set(true);
                    Ok(())
                })
                .await
            },
            |error| !writing.get() && changed(error),
        )
        .await?;
        check()?;
        self.finish_scan(version, std::mem::take(&mut summary.canceled_deletes));
        Ok(summary)
    }

    pub async fn ensure_scanned<R: Runtime>(&self, host: &R) -> Result<(), R::Error> {
        if !self.scanned() {
            host.scan().await?;
        }
        if !self.scanned() {
            return Err(host.changed());
        }
        Ok(())
    }

    pub(crate) async fn pull<
        R: FileHost,
        T: crate::SessionStore<Error = R::Error>,
        I: pull::Workspace<Error = R::Error>,
        B: std::borrow::Borrow<I>,
    >(
        &self,
        host: &R,
        state: Coordinator,
        mode: PullMode,
        store: T,
        open: impl FnOnce(T, FileOperation<R>) -> (B, pull::Options),
    ) -> Result<(), R::Error> {
        let epoch = self.store_epoch();
        match &mode {
            PullMode::History => {
                if !self.scanned() {
                    return Err(host.changed());
                }
            }
            PullMode::Scheduled | PullMode::Recover(_) => self.ensure_scanned(host).await?,
        }
        self.check_store(host, epoch, "pull")?;
        if matches!(&mode, PullMode::Recover(ids) if ids.is_empty()) {
            return Ok(());
        }
        let deferred = store.deferred();
        self.check_store(host, epoch, "pull")?;
        let operation = FileOperation::new(host, deferred);
        let (io, mut options) = open(store, operation.clone());
        self.check_store(host, epoch, "pull")?;
        options.read_only = false;
        let check = |phase: &str| operation.check(phase);
        let service = pull::PullService::guarded(state, io.borrow(), options, &check);
        if let PullMode::Recover(ids) = mode {
            service.recover_entry_states(ids).await?;
            return self.check_store(host, epoch, "pull");
        }
        service.pull_once().await?;
        self.check_store(host, epoch, "pull")?;
        if mode == PullMode::Scheduled && !self.candidates.borrow().is_empty() {
            self.after_pull(&host.current_rules()?.rules, async |ids| {
                host.restore(Some(ids)).await.map(drop)
            })
            .await?;
        }
        Ok(())
    }

    pub async fn reapply<R: Runtime>(
        &self,
        host: &R,
        request_pull: impl FnOnce() -> Result<(), R::Error>,
    ) -> Result<usize, R::Error> {
        let result = host.restore(None).await;
        if result.is_err() && self.pending_config(host)? {
            request_pull()?;
        }
        result
    }
}

impl Operations {
    /// Hold a place ahead of shutdown before the first host callback. Tasks
    /// run concurrently. Only shutdown waits at the front of this queue.
    pub fn track_session<F: Future>(&self, work: F) -> impl Future<Output = F::Output> + use<F> {
        let ticket = self.session_tasks.reserve();
        async move {
            let result = work.await;
            drop(ticket);
            result
        }
    }

    /// Close admission before aborting sockets. Session work may enqueue local
    /// writes during cancellation, so take the queue barrier after it settles.
    pub fn shutdown<E, F, S, R>(
        &self,
        stop: S,
        release: R,
    ) -> impl Future<Output = Result<(), E>> + use<E, F, S, R>
    where
        F: Future<Output = Result<(), E>>,
        S: FnOnce() -> F,
        R: AsyncFnOnce() -> Result<(), E>,
    {
        self.schedule.borrow_mut().dispose();
        let stopped = stop();
        let drains = self.drains.clone();
        let tasks = self.session_tasks.clone();
        let sockets = self.sockets.clone();
        let local = self.local.clone();
        async move {
            let result = stopped.await;
            drains.reserve().wait().await;
            tasks.reserve().wait().await;
            sockets.reserve().wait().await;
            local.reserve().wait().await;
            result.and(release().await)
        }
    }
}

#[cfg(test)]
mod tests;
