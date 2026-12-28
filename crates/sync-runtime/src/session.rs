//! File rules, store attachment, journal replay and resources of a live vault.
pub(crate) const PENDING_CHANGES: &str = "Pull-only sync requires a read-only replica with no pending local changes. \
    Use a fresh backup directory or resolve the pending changes with `synch sync` first.";

mod attachment;
pub mod config;
pub mod events;
mod replay;
mod resources;
mod scan;
mod scope;
mod selection;
mod uploads;

pub use attachment::Attachment;
pub use resources::{JournalSource, LiveSession, RETRY_CACHE_BYTES};
pub use scan::{LocalHost, ScanHost, ScanResult, queue_scan};
pub use scope::{FileHost, FileOperation};
pub use selection::FileSelection;

pub(crate) use replay::SessionResources;
pub(crate) use scan::{history_mutation, queue_scan_for};
pub(crate) use uploads::UploadedBlobs;

use crate::{
    driver::Scheduler,
    execution::{coordinator::Coordinator, selection::SelectionCache},
    local::{events::EventGate, reconcile},
};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_rules::PathRules;

/// Queues and file selection for a single runtime. Store changes invalidate both.
#[derive(Default)]
pub struct SessionState {
    pub(crate) scheduler: Scheduler,
    pub(crate) uploaded_blobs: UploadedBlobs,
    pub(crate) event_gate: EventGate,

    pub(crate) selection: Rc<SelectionCache<(u64, u32)>>,
    version: Cell<u32>,
    scanned: Cell<u32>,
    scan_requests: Cell<u64>,
    candidates: RefCell<Rc<config::Candidates>>,
}

/// Identifies the store attachment and selection rules that admitted file work.
#[derive(Clone, Copy)]
pub(crate) struct FileVersion {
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
            host.session_state(),
            || host.store_changed(operation),
            || host.changed(),
        )
    }

    pub(crate) fn check<E>(
        &self,
        session: &SessionState,
        store_changed: impl FnOnce() -> E,
        rules_changed: impl FnOnce() -> E,
    ) -> Result<(), E> {
        if session.scheduler.store_epoch() != self.epoch {
            return Err(store_changed());
        }
        if session.version() != self.rules {
            return Err(rules_changed());
        }
        Ok(())
    }
}
impl SessionState {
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

    pub(crate) fn scan_requests(&self) -> u64 {
        self.scan_requests.get()
    }

    fn finish_scan(&self, version: u32, canceled: Vec<(String, String)>) {
        self.candidates.replace(config::Candidates::new(canceled));
        self.scanned.set(version);
    }

    /// A reconnect at the current cursor can still have work from a local
    /// rule change. Check the in-memory restore list before reading markers.
    pub async fn newly_included<R: RulesHost>(
        &self,
        host: &R,
        deferred: impl AsyncFnOnce() -> Result<bool, R::Error>,
    ) -> Result<bool, R::Error> {
        if self.pending_config(host)? {
            return Ok(true);
        }
        deferred().await
    }

    pub(crate) fn has_candidates(&self) -> bool {
        !self.candidates.borrow().is_empty()
    }

    pub(crate) fn pending_config<R: RulesHost>(&self, host: &R) -> Result<bool, R::Error> {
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

#[allow(async_fn_in_trait)]
pub trait RulesHost {
    type Error;
    fn current_rules(&self) -> Result<Rc<FileSelection>, Self::Error>;
    fn changed(&self) -> Self::Error;
    fn store_changed(&self, operation: &str) -> Self::Error;
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize, Self::Error>;
}

impl SessionState {
    pub(crate) fn check_store<R: RulesHost>(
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
        let version = self.file_version();
        let check = || version.check(self, &store_changed, &rules_changed);
        let (options, rules, open) = prepare()?;
        let mut summary = reconcile::run(state, &rules, options, open, check, changed).await?;
        check()?;
        self.finish_scan(version.rules, std::mem::take(&mut summary.canceled_deletes));
        Ok(summary)
    }

    pub(crate) async fn ensure_scanned<E>(
        &self,
        changed: impl FnOnce() -> E,
        scan: impl AsyncFnOnce() -> Result<(), E>,
    ) -> Result<(), E> {
        if !self.scanned() {
            scan().await?;
        }
        if !self.scanned() {
            return Err(changed());
        }
        Ok(())
    }

    pub(crate) async fn ensure_transfer_scan<R: ScanHost>(
        &self,
        host: &R,
        watch: &crate::driver::StoreWatch,
        phase: &str,
    ) -> Result<(), R::Error> {
        watch
            .during(
                || host.store_changed(phase),
                async || {
                    self.ensure_scanned(
                        || host.changed(),
                        async || queue_scan(host.clone())?.await.map(drop),
                    )
                    .await
                },
            )
            .await
    }

    pub(crate) async fn reapply<R: RulesHost>(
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
