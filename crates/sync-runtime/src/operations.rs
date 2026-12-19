pub mod config;
pub mod events;
mod execution;
mod local;
pub(crate) use local::history_mutation;
pub use local::{LocalHost, ScanHost, ScanResult, queue_scan};
mod selection;
pub(crate) use execution::SessionResources;
pub use execution::{Attachment, FileHost, FileOperation};
pub use selection::FileSelection;

use crate::{coordinator::Coordinator, pull, reconcile, rules::PathRules};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};

#[derive(Default)]
pub struct Operations {
    pub(crate) scheduler: crate::scheduler::Scheduler,
    pub(crate) event_gate: crate::local::events::EventGate,

    selection: Rc<pull::SelectionCache<(u64, u32)>>,
    version: Cell<u32>,
    scanned: Cell<u32>,
    candidates: RefCell<Rc<config::Candidates>>,
}

/// Identifies the store attachment and selection rules that admitted file work.
#[derive(Clone, Copy)]
pub struct FileVersion {
    epoch: u64,
    rules: u32,
}
impl FileVersion {
    pub(crate) fn check_host<H: FileHost>(
        &self,
        host: &H,
        operation: &str,
    ) -> Result<(), H::Error> {
        self.check(
            host.operations(),
            || host.store_changed(operation),
            || host.changed(),
        )
    }

    pub(crate) fn check<E>(
        &self,
        ops: &Operations,
        store_changed: impl FnOnce() -> E,
        rules_changed: impl FnOnce() -> E,
    ) -> Result<(), E> {
        if ops.scheduler.store_epoch() != self.epoch {
            return Err(store_changed());
        }
        if ops.version() != self.rules {
            return Err(rules_changed());
        }
        Ok(())
    }
}
impl Operations {
    pub(crate) fn file_version(&self) -> FileVersion {
        FileVersion {
            epoch: self.scheduler.store_epoch(),
            rules: self.version(),
        }
    }
    pub(crate) fn change_store(&self) {
        self.selection.invalidate();
        self.candidates.take();
        self.scheduler.change_store();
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

    pub(crate) async fn after_pull<E>(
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
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, Self::Error>;
}

impl Operations {
    pub(crate) fn check_store<R: Runtime>(
        &self,
        host: &R,
        epoch: u64,
        operation: &str,
    ) -> Result<(), R::Error> {
        if self.scheduler.store_epoch() != epoch {
            return Err(host.store_changed(operation));
        }
        Ok(())
    }

    pub(crate) async fn reconcile<
        I: reconcile::Scan,
        R: reconcile::ScanRules<I::Error>,
        F: AsyncFn() -> Result<I, I::Error>,
    >(
        &self,
        state: &Coordinator,
        rules_changed: impl Fn() -> I::Error,
        store_changed: impl Fn() -> I::Error,
        prepare: impl FnOnce() -> Result<(reconcile::Options, R, F), I::Error>,
        changed: impl Fn(&I::Error) -> bool,
    ) -> Result<reconcile::Summary, I::Error> {
        // Only rebuild snapshots before the first write. A failed commit may
        // already have persisted part of the batch.
        let version = self.file_version();
        let check = || version.check(self, &store_changed, &rules_changed);
        let (options, rules, open) = prepare()?;
        let writing = Cell::new(false);
        let mut summary = crate::coordinator::retry(
            async || {
                check()?;
                let watch = state.watch();
                let io = open().await?;
                check()?;
                reconcile::attempt(&io, &rules, options, watch, check, || writing.set(true)).await
            },
            |error| !writing.get() && changed(error),
        )
        .await?;
        check()?;
        self.finish_scan(version.rules, std::mem::take(&mut summary.canceled_deletes));
        Ok(summary)
    }

    pub(crate) async fn ensure_scanned<R: Runtime>(
        &self,
        host: &R,
        scan: impl AsyncFnOnce() -> Result<(), R::Error>,
    ) -> Result<(), R::Error> {
        if !self.scanned() {
            scan().await?;
        }
        if !self.scanned() {
            return Err(host.changed());
        }
        Ok(())
    }

    pub(crate) async fn ensure_transfer_scan<R: ScanHost>(
        &self,
        host: &R,
        watch: &crate::scheduler::StoreWatch,
        phase: &str,
    ) -> Result<(), R::Error> {
        watch
            .during(
                || host.store_changed(phase),
                async || {
                    self.ensure_scanned(host, async || queue_scan(host.clone())?.await.map(drop))
                        .await
                },
            )
            .await
    }

    pub(crate) async fn pull<
        R: ScanHost,
        T: crate::store::SessionStore<Error = R::Error>,
        I: pull::Workspace<Error = R::Error>,
        B: std::borrow::Borrow<I>,
    >(
        &self,
        host: &R,
        attachment: Attachment<T>,
        mode: PullMode,
        open: impl FnOnce(T, FileOperation<R>) -> (B, pull::Options),
    ) -> Result<(), R::Error> {
        let changed = || host.store_changed("pull");
        let watch = &attachment.watch;
        match &mode {
            PullMode::History => {
                watch.check(changed)?;
                if !self.scanned() {
                    return Err(host.changed());
                }
            }
            PullMode::Scheduled | PullMode::Recover(_) => {
                self.ensure_transfer_scan(host, watch, "pull").await?
            }
        }
        if matches!(&mode, PullMode::Recover(ids) if ids.is_empty()) {
            return Ok(());
        }
        let operation = attachment.file_operation(host, "pull")?;
        let (io, mut options) =
            watch.call(changed, || Ok(open(attachment.store, operation.clone())))?;
        options.read_only = false;
        let check = |phase: &str| operation.check(phase);
        let service = pull::PullService::guarded(attachment.state, io.borrow(), options, &check);
        if let PullMode::Recover(ids) = mode {
            return watch
                .during(changed, async || service.recover_entry_states(ids).await)
                .await;
        }
        watch
            .during(changed, async || service.pull_once().await)
            .await?;
        if mode == PullMode::Scheduled && !self.candidates.borrow().is_empty() {
            let rules = watch.call(changed, || host.current_rules())?;
            self.after_pull(&rules.rules, async |ids| {
                host.restore(Some(ids)).await.map(drop)
            })
            .await?;
        }
        Ok(())
    }

    pub(crate) async fn reapply<R: Runtime>(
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

#[cfg(test)]
mod tests;
