use super::{FileHost, Operations};
use crate::{reconcile::Summary, scheduler::lifecycle::Changes};

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanResult {
    pub files_scanned: usize,
    pub files_queued_for_upsert: usize,
    pub files_queued_for_delete: usize,
}

impl From<ScanResult> for Changes {
    fn from(result: ScanResult) -> Self {
        Self {
            files_queued_for_upsert: result.files_queued_for_upsert,
            files_queued_for_delete: result.files_queued_for_delete,
        }
    }
}

impl Operations {
    pub fn check_open(&self) -> Result<(), &'static str> {
        self.scheduler.schedule.borrow().check_open()
    }

    /// Reserve immediately so later submissions cannot extend this wait.
    pub fn local_barrier(&self) -> Option<impl Future<Output = ()> + use<>> {
        self.scheduler
            .local
            .busy()
            .then(|| self.scheduler.local.reserve().wait())
    }
}

#[allow(async_fn_in_trait)]
pub trait LocalHost: FileHost {
    fn invalid(message: &'static str) -> Self::Error;
    async fn local_activity<T>(
        &self,
        work: impl AsyncFnOnce() -> Result<T, Self::Error>,
    ) -> Result<T, Self::Error>;
    fn scanning(&self, active: bool) -> Result<(), Self::Error>;
    async fn scan_files(&self) -> Result<Summary, Self::Error>;
    fn deleted(&self, paths: Vec<String>) -> Result<(), Self::Error>;

    // Reserve and bind the store before returning to the host executor.
    fn local<T>(
        self,
        rename: bool,
        work: impl AsyncFnOnce(&Self) -> Result<T, Self::Error>,
    ) -> impl Future<Output = Result<T, Self::Error>> {
        let epoch = self.operations().scheduler.store_epoch();
        let ticket = self.operations().scheduler.local.reserve();
        async move {
            let check = || self.operations().check_store(&self, epoch, "local work");
            ticket
                .run(
                    rename,
                    async || {
                        check()?;
                        self.recover().await
                    },
                    async || {
                        self.local_activity(async || {
                            check()?;
                            work(&self).await
                        })
                        .await
                    },
                )
                .await
        }
    }

    async fn history_mutation<T>(
        self,
        work: impl AsyncFnOnce(&Self) -> Result<T, Self::Error>,
    ) -> Result<T, Self::Error> {
        let ops = self.operations();
        let epoch = ops.scheduler.store_epoch();
        ops.check_open().map_err(Self::invalid)?;
        ops.ensure_scanned(&self).await?;
        // The scan may have yielded to shutdown or a different store attachment.
        ops.check_open().map_err(Self::invalid)?;
        ops.check_store(&self, epoch, "local work")?;
        self.local(false, async move |host| {
            let ops = host.operations();
            ops.check_open().map_err(Self::invalid)?;
            if !ops.scanned() {
                return Err(host.changed());
            }
            work(host).await
        })
        .await
    }

    fn queue_scan(
        self,
    ) -> Result<impl Future<Output = Result<ScanResult, Self::Error>>, Self::Error> {
        // A scanning callback can submit another edit or start shutdown.
        let work = self.clone().local(false, async |host| {
            let summary = host.scan_files().await?;
            let result = ScanResult {
                files_scanned: summary.files_scanned,
                files_queued_for_upsert: summary.files_queued_for_upsert,
                files_queued_for_delete: summary.queued_deletes.len(),
            };
            if !summary.queued_deletes.is_empty() {
                host.deleted(summary.queued_deletes)?;
            }
            Ok(result)
        });
        self.scanning(true)?;
        let status = ScanStatus(Some(self));
        Ok(async move {
            let result = work.await;
            let finished = status.finish();
            let value = result?;
            finished?;
            Ok(value)
        })
    }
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
