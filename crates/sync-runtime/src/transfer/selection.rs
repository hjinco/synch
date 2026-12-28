//! A reconnect and its subsequent pull share the same selection cache and path policy.
use crate::{
    SyncRuntime,
    driver::connection::{Host as Connection, Socket},
    execution::selection::{
        Marker, PathFilter, PullStore, SelectionCheck, SelectionStore, has_newly_included_files,
    },
    ports::{SessionFiles, TransferHost},
    session::FileOperation,
};

pub struct PullFiles<R: TransferHost> {
    pub store: R::Store,
    pub policy: FileOperation<R>,
    selection: SelectionCheck<(u64, u32)>,
}
impl<R: SessionFiles> PullFiles<R> {
    pub(super) fn new(store: R::Store, policy: FileOperation<R>) -> Self {
        let selection = policy.selection();
        Self {
            store,
            policy,
            selection,
        }
    }
}
impl<R: SessionFiles> PathFilter for PullFiles<R> {
    type Error = <R as Connection>::Error;
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error> {
        let exclusion = if self.policy.host.storage_excluded(path).await? {
            sync_rules::Exclusion::Storage(true)
        } else {
            self.policy.excluded(path).await?
        };
        Ok(self.selection.excluded(exclusion))
    }
}
impl<R: SessionFiles<Store: PullStore>> SelectionStore for PullFiles<R> {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error> {
        self.store.markers().await
    }
    fn needs_scan(&self) -> bool {
        self.selection.needs_scan()
    }
    fn remember(&self, pending: bool) {
        self.selection.remember(pending)
    }
}

impl<S: Socket, T: PullStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn newly_included<
        R: SessionFiles<Store = T, Socket = S> + Connection<Error = S::Error>,
    >(
        &self,
        host: &R,
    ) -> Result<bool, S::Error> {
        let attachment = self.attached();
        let version = self.session.file_version();
        let included = self
            .session
            .newly_included(host, async || {
                let Some(attachment) = attachment.as_ref() else {
                    return Ok(false);
                };
                let policy = attachment.files_at(host, version, "pull")?;
                has_newly_included_files(&PullFiles::new(attachment.store.clone(), policy)).await
            })
            .await?;
        version.check_host(host, "pull")?;
        Ok(included)
    }
}
