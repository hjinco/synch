pub mod config;
pub(crate) mod queue;
mod selection;
pub use selection::FileSelection;

use crate::{
    coordinator::Coordinator,
    pull,
    push::{service as push, uploads::Uploads},
    reconcile,
    rules::PathRules,
};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

#[derive(Default)]
pub struct Operations {
    pub schedule: Rc<RefCell<crate::scheduler::Schedule>>,
    pub local: queue::SerialQueue,
    // A device may have only one socket per vault. History holds its place
    // until close. Automatic sync holds it through handshake and initialization.
    pub sockets: queue::SerialQueue,
    pub(crate) drains: queue::SerialQueue,
    session_tasks: queue::SerialQueue,
    pub uploads: Uploads,
    store_epoch: Cell<u64>,
    version: Cell<u32>,
    scanned: Cell<u32>,
    candidates: RefCell<Rc<config::Candidates>>,
}

impl Operations {
    pub fn store_epoch(&self) -> u64 {
        self.store_epoch.get()
    }

    pub(crate) fn change_store(&self) {
        self.store_epoch.set(self.store_epoch.get().wrapping_add(1));
        self.candidates.take();
    }

    pub fn version(&self) -> u32 {
        self.version.get()
    }
    pub fn invalidate(&self) {
        self.version.set(self.version.get().wrapping_add(1));
    }
    fn scanned(&self) -> bool {
        self.scanned.get() == self.version()
    }

    fn finish_scan(&self, version: u32, canceled: Vec<(String, String)>) {
        self.candidates.replace(config::Candidates::new(canceled));
        self.scanned.set(version);
    }

    pub fn pending_config<R: Runtime>(&self, host: &R) -> Result<bool, R::Error> {
        let candidates = self.candidates.borrow().clone();
        Ok(!candidates.is_empty() && candidates.pending(&host.rules()?))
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

#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PullMode {
    Scheduled,
    ReadOnly,
    History,
}

#[allow(async_fn_in_trait)]
pub trait Runtime {
    type Error;
    fn rules(&self) -> Result<PathRules, Self::Error>;
    fn changed(&self) -> Self::Error;
    async fn scan(&self) -> Result<(), Self::Error>;
    async fn recover(&self) -> Result<(), Self::Error>;
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, Self::Error>;
}

impl Operations {
    pub async fn reconcile<I: reconcile::Scan>(
        &self,
        state: &Coordinator,
        options: reconcile::Options,
        rules_changed: impl Fn() -> I::Error,
        open: impl AsyncFn() -> Result<I, I::Error>,
        changed: impl Fn(&I::Error) -> bool,
    ) -> Result<reconcile::Summary, I::Error> {
        let store = self.store_epoch();
        // Watch before listing files. A failed commit may already have persisted
        // part of the batch, so only rebuild snapshots before the first write.
        let version = self.version();
        let writing = Cell::new(false);
        let mut summary = crate::coordinator::retry(
            async || {
                let watch = state.watch();
                let io = open().await?;
                reconcile::attempt(&io, options, watch, || {
                    if self.version() != version {
                        return Err(rules_changed());
                    }
                    writing.set(true);
                    Ok(())
                })
                .await
            },
            |error| !writing.get() && changed(error),
        )
        .await?;
        if self.store_epoch() == store {
            self.finish_scan(version, std::mem::take(&mut summary.canceled_deletes));
        }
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

    pub async fn push<R: Runtime, I: push::QueueIo<Error = R::Error> + push::Commit>(
        &self,
        host: &R,
        priority: Vec<String>,
        workers: Option<usize>,
        open: impl AsyncFnOnce() -> Result<(u64, I), R::Error>,
    ) -> Result<push::PushReport, R::Error> {
        self.ensure_scanned(host).await?;
        host.recover().await?;
        if !self.scanned() {
            return Err(host.changed());
        }
        let (cursor, io) = open().await?;
        push::PushService::new(cursor, priority, workers)
            .push_pending(&io)
            .await
    }

    pub async fn pull<R: Runtime, I: pull::Workspace<Error = R::Error>>(
        &self,
        host: &R,
        state: Coordinator,
        mode: PullMode,
        open: impl FnOnce() -> Result<(I, pull::Options), R::Error>,
    ) -> Result<pull::ResultSummary, R::Error> {
        match mode {
            PullMode::ReadOnly => (),
            PullMode::History => {
                if !self.scanned() {
                    return Err(host.changed());
                }
            }
            PullMode::Scheduled => self.ensure_scanned(host).await?,
        }
        let (io, mut options) = open()?;
        options.read_only = mode == PullMode::ReadOnly;
        let result = pull::PullService::new(state, &io, options)
            .pull_once()
            .await?;
        if mode == PullMode::Scheduled && !self.candidates.borrow().is_empty() {
            self.after_pull(&host.rules()?, async |ids| {
                host.restore(Some(ids)).await.map(drop)
            })
            .await?;
        }
        Ok(result)
    }

    pub async fn recover_entries<R: Runtime, I: pull::Workspace<Error = R::Error>>(
        &self,
        host: &R,
        state: Coordinator,
        ids: Vec<String>,
        open: impl FnOnce() -> Result<(I, pull::Options), R::Error>,
    ) -> Result<(), R::Error> {
        self.ensure_scanned(host).await?;
        if ids.is_empty() {
            return Ok(());
        }
        let (io, mut options) = open()?;
        options.read_only = false;
        pull::PullService::new(state, &io, options)
            .recover_entry_states(ids)
            .await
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
