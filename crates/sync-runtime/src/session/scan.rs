use super::{Attachment, FileHost, SessionState};
use crate::local::reconcile::Summary;
use crate::{SessionStore, local::reconcile};
use sync_trace::evidence::Trigger;

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub files_scanned: usize,
    #[serde(skip)]
    pub(crate) deferred_reads: bool,
    pub files_queued_for_upsert: usize,
    pub files_queued_for_delete: usize,
}

impl From<&ScanResult> for sync_core::planner::control::scan::Scan {
    fn from(result: &ScanResult) -> Self {
        Self {
            upserts: result.files_queued_for_upsert,
            deletes: result.files_queued_for_delete,
            deferred_reads: result.deferred_reads,
        }
    }
}

impl SessionState {
    pub fn check_open(&self) -> Result<(), &'static str> {
        self.scheduler.schedule.borrow().check_open()
    }

    /// Reserve immediately so later submissions cannot extend this wait.
    pub(crate) fn local_barrier(&self) -> Option<impl Future<Output = ()> + use<>> {
        self.scheduler
            .local
            .busy()
            .then(|| self.scheduler.local.reserve().wait())
    }
}

#[allow(async_fn_in_trait)]
pub trait LocalHost: FileHost {
    type FileStore: Clone;
    fn attachment(&self) -> Option<Attachment<Self::FileStore>>;
    async fn replay_files(
        &self,
        attachment: &Attachment<Self::FileStore>,
    ) -> Result<(), Self::Error>;
    fn invalid(message: &'static str) -> Self::Error;
    async fn local_activity<T>(
        &self,
        work: impl AsyncFnOnce() -> Result<T, Self::Error>,
    ) -> Result<T, Self::Error>;
    fn scanning(&self, active: bool) -> Result<(), Self::Error>;

    // Reserve and bind the store before returning to the host executor.
    fn local<T>(
        self,
        rename: bool,
        work: impl AsyncFnOnce(&Self) -> Result<T, Self::Error>,
    ) -> impl Future<Output = Result<T, Self::Error>> {
        self.local_attached(rename, async move |host, _| work(host).await)
    }

    fn local_attached<T>(
        self,
        rename: bool,
        work: impl AsyncFnOnce(&Self, Option<&Attachment<Self::FileStore>>) -> Result<T, Self::Error>,
    ) -> impl Future<Output = Result<T, Self::Error>> {
        let watch = self.session_state().scheduler.watch_store();
        let ticket = self.session_state().scheduler.local.reserve();
        let attachment = self.attachment();
        async move {
            ticket.enter().await;
            let check = || watch.check(|| self.store_changed("local work"));
            let recover = async || {
                check()?;
                if let Some(bound) = &attachment {
                    self.replay_files(bound).await?;
                }
                Ok(())
            };
            let apply = async || {
                self.local_activity(async || {
                    check()?;
                    work(&self, attachment.as_ref()).await
                })
                .await
            };
            // A rename claims the original entry before recovery can rebase it.
            if rename {
                let result = apply().await?;
                recover().await?;
                Ok(result)
            } else {
                recover().await?;
                apply().await
            }
        }
    }
}

pub(super) async fn history_mutation_with<H: LocalHost, T>(
    host: H,
    scan: impl AsyncFnOnce() -> Result<(), H::Error>,
    work: impl AsyncFnOnce(&H) -> Result<T, H::Error>,
) -> Result<T, H::Error> {
    let ops = host.session_state();
    let epoch = ops.scheduler.store_epoch();
    ops.check_open().map_err(H::invalid)?;
    ops.ensure_scanned(|| host.changed(), scan).await?;
    // The scan may have yielded to shutdown or a different store attachment.
    ops.check_open().map_err(H::invalid)?;
    ops.check_store(&host, epoch, "local work")?;
    host.local(false, async move |host| {
        let ops = host.session_state();
        ops.check_open().map_err(H::invalid)?;
        if !ops.scanned() {
            return Err(host.changed());
        }
        work(host).await
    })
    .await
}

pub(super) fn queue_scan_with<H: LocalHost>(
    host: H,
    trigger: Trigger,
    scan: impl AsyncFnOnce(&H, Option<&Attachment<H::FileStore>>) -> Result<Summary, H::Error>,
) -> Result<impl Future<Output = Result<ScanResult, H::Error>>, H::Error> {
    host.session_state().check_open().map_err(H::invalid)?;
    use sync_trace::evidence::{Local, Subject};
    let scope = host.session_state().scheduler.observer().scope();
    let cause = scope.local(Subject::default(), Local::ScanRequested(trigger));
    let scope = scope.because(cause);
    let requests = &host.session_state().scan_requests;
    requests.set(requests.get().wrapping_add(1));
    // A scanning callback can submit another edit or start shutdown.
    let work = host
        .clone()
        .local_attached(false, async move |host, attachment| {
            scope.local(Subject::default(), Local::Scanning);
            let bound;
            let attachment = if let Some(a) = attachment
                && scope.enabled()
            {
                bound = a.with_trace(scope.clone());
                Some(&bound)
            } else {
                attachment
            };
            let summary = scan(host, attachment).await.inspect_err(|_| {
                scope.local(Subject::default(), Local::ScanFailed);
            })?;
            scope.local(
                Subject::default(),
                Local::Scanned {
                    deferred_reads: summary.deferred_reads,
                },
            );
            Ok(ScanResult {
                files_scanned: summary.files_scanned,
                deferred_reads: summary.deferred_reads,
                files_queued_for_upsert: summary.files_queued_for_upsert,
                files_queued_for_delete: summary.queued_deletes,
            })
        });
    host.scanning(true)?;
    let status = ScanStatus(Some(host));
    Ok(async move {
        let result = work.await;
        let finished = status.finish();
        let value = result?;
        finished?;
        Ok(value)
    })
}

// A Rust caller can drop a scan while it is waiting for the local queue.
struct ScanStatus<H: LocalHost>(Option<H>);

impl<H: LocalHost> ScanStatus<H> {
    fn finish(mut self) -> Result<(), H::Error> {
        self.0.take().unwrap().scanning(false)
    }
}

impl<H: LocalHost> Drop for ScanStatus<H> {
    fn drop(&mut self) {
        if let Some(host) = self.0.take() {
            let _ = host.scanning(false);
        }
    }
}

type ListingResult<Open, E> = Result<(reconcile::Options, Open), E>;

/// Platform listing primitives for a scan. The runtime owns queue admission,
/// recovery, stale-listing retries and the reconciliation commit.
#[allow(async_fn_in_trait)]
pub trait ScanHost: LocalHost<FileStore: SessionStore<Error = Self::Error>> {
    type Listing: reconcile::Scan<Error = Self::Error>;
    /// Only the background poll can skip reconciliation. A missing baseline
    /// or uncertain observation must fall through to the regular scan.
    async fn poll_unchanged(&self) -> bool {
        false
    }
    fn prepare_listing(
        &self,
        store: Self::FileStore,
    ) -> ListingResult<impl AsyncFn() -> Result<Self::Listing, Self::Error>, Self::Error>;
    fn stale_listing(&self, error: &Self::Error) -> bool;
}

/// Claim a FIFO slot immediately so unpolled host futures cannot reorder scans.
pub fn queue_scan<H: ScanHost>(
    host: H,
) -> Result<impl Future<Output = Result<ScanResult, H::Error>>, H::Error> {
    queue_scan_for(host, Trigger::Prerequisite)
}

pub(crate) fn queue_scan_for<H: ScanHost>(
    host: H,
    trigger: Trigger,
) -> Result<impl Future<Output = Result<ScanResult, H::Error>>, H::Error> {
    let scan = queue_scan_with(host, trigger, async |host, attachment| {
        let bound = attachment.ok_or_else(H::FileStore::missing)?;
        host.session_state()
            .reconcile(
                &bound.state,
                || host.changed(),
                || host.store_changed("local work"),
                || {
                    let policy = bound.file_operation(host, "local work")?;
                    let (options, open) = host.prepare_listing(bound.store.clone())?;
                    Ok((options, policy, open))
                },
                |error| host.stale_listing(error),
            )
            .await
    })?;
    // A scan includes the entire reconciliation future. Keep it off enclosing
    // Wasm session stacks, including scheduled scans and history prerequisites.
    Ok(Box::pin(scan))
}

pub(crate) async fn history_mutation<H: ScanHost, T>(
    host: H,
    work: impl AsyncFnOnce(&H) -> Result<T, H::Error>,
) -> Result<T, H::Error> {
    history_mutation_with(
        host.clone(),
        async || {
            queue_scan_for(host.clone(), Trigger::History)?
                .await
                .map(drop)
        },
        work,
    )
    .await
}
