use super::*;
use content::Io;
use serde_json::Value;
use sync_runtime::{
    FileStatus, Operation,
    application::{TransferHost, Upload, pull::PullWorkspace},
    operations::LocalHost,
    push::{adapter, commit, workspace::Files},
    realtime::Request,
    vault,
};
pub struct Push {
    policy: Policy,
    uploads: content::Upload,
    socket: Socket,
}
impl Files for Push {
    type Error = Error;
    fn device(&self, p: &str) -> Result<bool> {
        self.policy.excludes_upload(p)
    }
    async fn excluded(&self, p: &str) -> Result<bool> {
        Ok(self.policy.alias(p).await?.excluded())
    }
    async fn hidden(&self, p: &str) -> Result<bool> {
        self.policy.host.vault.excluded(p)
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        self.policy.host.vault.same(a, b)
    }
    async fn lookup(&self, p: &str) -> Result<Option<String>> {
        self.policy.host.vault.physical(p)
    }
    fn supports_aliases(&self) -> bool {
        true
    }
    async fn copy(&self, p: &str) -> Result<String> {
        let v = &self.policy.host.vault;
        vault::conflict_copy(
            v,
            p,
            crate::vault::local_time(),
            &uuid::Uuid::new_v4().to_string(),
            async || v.read_bytes(p),
        )
        .await
    }
    fn conflict(&self, _: &str, _: Operation, p: &str, copy: Option<&str>) -> Result<()> {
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
    async fn stat(&self, p: &str) -> Result<Option<sync_runtime::mutation::Stat>> {
        self.policy.host.vault.file_stat(p)
    }
    async fn file_size(&self, p: &str) -> Result<Option<f64>> {
        Ok(self.stat(p).await?.map(|s| s.size))
    }
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<()> {
        Ok(())
    }
    fn event(&self, _: &Value, _: &str, _: FileStatus<'_>) -> Result<()> {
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
    async fn reconcile(&self) -> Result<()> {
        self.policy.host.clone().queue_scan()?.await.map(drop)
    }
    fn stalled(&self) -> Error {
        invalid("Push stalled while files were changing")
    }
    fn encode(&self, rows: Vec<Value>) -> Result<Value> {
        Ok(Value::Array(rows))
    }
    async fn send(&self, p: Value) -> Result<Vec<commit::Reply>> {
        let mut reply = self.socket.request(Request::CommitMany, p).await?;
        Ok(serde_json::from_value(reply["results"].take())?)
    }
}
impl TransferHost for Run {
    type Store = Store;
    type Files<'a> = Run;
    type Workspace = PullWorkspace<pull::Pull>;
    fn runtime(&self) -> &Rc<SyncRuntime<Socket, Store>> {
        &self.engine
    }
    fn files(&self) -> Run {
        self.clone()
    }
    fn progress(&self) -> &impl activity::Host<Store, Error = Error> {
        self
    }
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
    fn upload_limits(&self, socket: &Socket) -> (u64, Option<usize>) {
        (socket.policy().max_file_size_bytes, None)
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
        let context = self.live.upload_content(u.vault, u.policy.clone())?;
        Ok(Push {
            uploads: Io {
                run: self.clone(),
                context,
            },
            policy: u.policy,
            socket: socket.clone(),
        })
    }
    async fn quota_exceeded(&self) -> Result<()> {
        self.terminal
            .send_replace(Some(invalid("Remote vault storage quota exceeded")));
        Ok(())
    }
    async fn is_deferred(&self, id: &str) -> Result<bool> {
        use sync_runtime::SessionStore;
        Ok(self.store.marked(&[id.into()]).await?[0])
    }
    fn stale_revision(&self) -> Error {
        invalid("Unresolved stale revision")
    }
}
