use super::*;
use content::Io;
use serde_json::Value;
use sync_runtime::{
    FileStatus, Operation,
    application::{TransferHost, Upload, pull::PullWorkspace},
    push::{adapter, commit, v2, workspace::Files},
    realtime::Request,
};
pub struct Push {
    policy: Policy,
    uploads: content::Upload,
    socket: Socket,
}
impl Files for Push {
    type Error = Error;
    async fn hidden(&self, p: &str) -> Result<bool> {
        let vault = self.policy.host.vault.clone();
        let path = p.to_owned();
        blocking(move || vault.excluded(&path)).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        let vault = self.policy.host.vault.clone();
        let a = a.to_owned();
        let b = b.to_owned();
        blocking(move || vault.same(&a, &b)).await
    }
    async fn lookup(&self, p: &str) -> Result<Option<String>> {
        let vault = self.policy.host.vault.clone();
        let path = p.to_owned();
        blocking(move || vault.physical(&path)).await
    }
    fn supports_aliases(&self) -> bool {
        true
    }
    async fn copy(&self, p: &str) -> Result<String> {
        let v = &self.policy.host.vault;
        sync_vault_io::conflict_copy(
            v,
            p,
            crate::vault::local_time(),
            &uuid::Uuid::new_v4().to_string(),
            async || sync_vault_io::Writer::read(v, p).await,
        )
        .await
    }
    fn conflict(&self, _: &str, _: Operation, p: &str, copy: Option<&str>) -> Result<()> {
        if let Some(o) = &self.policy.host.observer {
            o.conflict();
        }
        eprintln!(
            "Conflict in {p}. Preserved copy: {}",
            copy.unwrap_or("(none)")
        );
        Ok(())
    }
    fn rejected(&self, e: &commit::ServerRejection) -> Error {
        Error::Remote {
            code: e.code.clone(),
            message: e.message.clone(),
            realtime: true,
            status: None,
        }
    }
}
impl adapter::Host for Push {
    type Error = Error;
    type Payload = Value;
    type Uploads = content::Upload;
    type Store = Store;
    type Owners = Store;
    type Files = Self;
    type Writer = Run;
    fn writer(&self) -> &Run {
        &self.policy.host
    }
    fn owners(&self) -> &Store {
        &self.policy.host.store
    }
    fn store(&self) -> &Store {
        self.owners()
    }
    fn files(&self) -> &Self {
        self
    }
    fn uploads(&self) -> &Self::Uploads {
        &self.uploads
    }
    fn check_hidden(&self) -> bool {
        true
    }
    async fn stat(&self, p: &str) -> Result<Option<sync_vault_store::Stat>> {
        let vault = self.policy.host.vault.clone();
        let path = p.to_owned();
        blocking(move || vault.file_stat(&path)).await
    }
    async fn file_size(&self, p: &str) -> Result<Option<f64>> {
        Ok(self.stat(p).await?.map(|s| s.size))
    }
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<()> {
        Ok(())
    }
    fn event(&self, _: Operation, path: &str, status: FileStatus<'_>) -> Result<()> {
        if let Some(observer) = &self.policy.host.observer {
            observer.file(path, status);
        }
        Ok(())
    }
    fn notify_blocked(&self) -> Result<()> {
        eprintln!("Blocked files changed");
        Ok(())
    }
    fn delay(&self, ms: u32) -> futures_util::future::LocalBoxFuture<'_, ()> {
        Box::pin(tokio::time::sleep(std::time::Duration::from_millis(
            ms.into(),
        )))
    }
    fn stalled(&self) -> Error {
        invalid("Push stalled while files were changing")
    }
    fn encode_v2(&self, rows: &[v2::WireMutation<'_>]) -> Result<Value> {
        Ok(serde_json::to_value(rows)?)
    }
    async fn send(&self, request: Request, p: Value) -> Result<Vec<commit::Reply>> {
        let reply = self.socket.request(request, p).await?;
        let results = serde_json::from_value::<commit::BatchReply>(reply)?.results;
        self.policy.host.observe_commits(&results);
        Ok(results)
    }
}

impl Run {
    pub(super) fn observe_commits(&self, results: &[commit::Reply]) {
        if let Some(observer) = &self.observer {
            for result in results {
                if let Some((id, cursor)) = result.acknowledgement() {
                    observer.accepted(id, cursor);
                }
            }
        }
    }
}
impl TransferHost for Run {
    type Store = Store;
    type Files<'a> = Run;

    fn runtime(&self) -> &Rc<SyncRuntime<Socket, Store>> {
        &self.engine
    }
    fn files(&self) -> Run {
        self.clone()
    }
    fn progress(&self) -> &impl activity::Host<Store, Error = Error> {
        self
    }
    async fn quota_exceeded(&self) -> Result<()> {
        self.terminal
            .send_replace(Some(invalid("Remote vault storage quota exceeded")));
        Ok(())
    }
    fn stale_revision(&self) -> Error {
        invalid("Unresolved stale revision")
    }
}
impl sync_runtime::application::LegacyHost for Run {
    type Workspace = PullWorkspace<pull::Pull>;
    fn pull_workspace(
        &self,
        store: Store,
        policy: FileOperation<Self::Files<'_>>,
        socket: &Socket,
        id: u64,
    ) -> (
        impl std::borrow::Borrow<Self::Workspace>,
        sync_runtime::pull::Options,
    ) {
        PullWorkspace::open(
            pull::Pull {
                run: self.clone(),
                socket: socket.clone(),
            },
            store,
            policy,
            id,
        )
    }
    fn upload_workers(&self) -> Option<usize> {
        None
    }
    async fn upload_vault(&self) -> Result<String> {
        self.access.token().await?;
        Ok(self.access.vault.clone())
    }
    fn open_upload<'a>(
        &'a self,
        socket: &'a Socket,
        u: Upload<Store, Run>,
    ) -> Result<impl adapter::Host<Error = Error> + 'a> {
        let context = self
            .live
            .upload_content(socket, u.vault, u.policy.clone())?;
        Ok(Push {
            uploads: Io {
                run: self.clone(),
                context,
            },
            policy: u.policy,
            socket: socket.clone(),
        })
    }
}
