use super::{
    decode, encode,
    files::Vault,
    upload::{JsUploads, Uploads},
};
use crate::platform::FileEvents;
use crate::{connection::Socket, local, operations::Store};
use js_sys::Promise;
use serde_json::Value;

use sync_runtime::push::progress::Progress;
use sync_runtime::push::{commit, service::*};
use sync_runtime::realtime::Request as SocketRequest;
use sync_runtime::{local::Stat, push::workspace::*};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// Rust holds each file's mutation and upload. The host supplies vault,
// session and diagnostic primitives. File bytes stay in host buffers.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = crate::platform::Primitives,
        extends = crate::platform::Files,
        extends = local::Host,
        extends = crate::blob::BlobFetch
    )]
    #[derive(Clone)]
    pub type Io;
    #[wasm_bindgen(method, getter, js_name=uploadEvents)]
    fn events(this: &Io) -> FileEvents;
    /// The stored spelling of a file at `path`, or null.
    #[wasm_bindgen(method, catch)]
    pub(super) async fn present(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=copyFile)]
    pub(super) async fn write_copy(this: &Io, from: &str, to: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(super) fn conflict(this: &Io, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    pub(super) fn rejection(this: &Io, code: &str, message: &str) -> JsValue;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, ms: u32) -> Timer;
    type Timer;
    #[wasm_bindgen(method, getter)]
    fn done(this: &Timer) -> Promise;
    #[wasm_bindgen(method)]
    fn cancel(this: &Timer);
    #[wasm_bindgen(method)]
    fn stalled(this: &Io) -> JsValue;
    /// The file's stat, or null when the host cannot stat files.
    #[wasm_bindgen(method, catch)]
    async fn stat(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    /// The file's size, or null when the host cannot read sizes alone.
    #[wasm_bindgen(method, catch, js_name=fileSize)]
    async fn file_size(this: &Io, path: &str) -> Result<JsValue, JsValue>;

}

type File = sync_runtime::push::adapter::File<JsUploads>;
struct Adapter<'a> {
    writer: local::Io,
    runtime: &'a Run,
    state: sync_runtime::coordinator::Coordinator,
    generation: u64,
    owners: crate::coordinator::Owners,
    store: Store,
    files: Vault,
    uploads: JsUploads,
    socket: &'a Socket,
    activity: u64,
    limit: u64,
}
impl Adapter<'_> {
    fn io(&self) -> &Io {
        &self.files.io
    }
}

impl sync_runtime::push::adapter::Host for Adapter<'_> {
    type Error = JsValue;
    type Uploads = JsUploads;
    type Store = crate::store::Tables;
    type Owners = crate::coordinator::Owners;
    type Files = Vault;
    type Writer = local::Io;
    fn workspace(
        &self,
    ) -> Workspace<'_, crate::store::Tables, crate::coordinator::Owners, Vault, crate::local::Io>
    {
        Workspace {
            writer: &self.writer,
            state: &self.state,
            owners: &self.owners,
            store: &self.store,
            files: &self.files,
            limit: self.limit,
        }
    }

    fn uploads(&self) -> &JsUploads {
        &self.uploads
    }
    fn tracking(&self) -> &sync_runtime::push::uploads::Uploads {
        &self.runtime.engine.core.uploads
    }
    fn vault(&self) -> &str {
        &self.uploads.context.vault
    }
    fn check_hidden(&self) -> bool {
        self.io().check_hidden()
    }
    async fn stat(&self, path: &str) -> Result<Option<Stat>, JsValue> {
        decode(&self.io().stat(path).await?)
    }
    async fn file_size(&self, path: &str) -> Result<Option<f64>, JsValue> {
        decode(&self.io().file_size(path).await?)
    }
    fn transfer(
        &self,
        path: &str,
        size: Option<f64>,
    ) -> Result<<JsUploads as sync_platform::Content>::Transfer, JsValue> {
        self.uploads.js.transfer(path, size)
    }
    fn started(&self, file: &File) -> Result<(), JsValue> {
        self.io().events().started(encode(file.op())?, file.path())
    }
    fn failed(&self, file: &File, reason: &str) -> Result<(), JsValue> {
        self.io()
            .events()
            .failed(encode(file.op())?, file.path(), reason)
    }
    fn interrupted(&self) -> bool {
        self.runtime
            .engine
            .core
            .schedule
            .borrow()
            .should_yield_push(self.generation)
    }
    fn memory_waiting(&self) -> bool {
        self.uploads.context.cache.budget.pending() != 0
    }
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, JsValue> {
        let found: Vec<Option<Value>> = self.store.lookup_markers(ids).await?;
        Ok(found.into_iter().map(|marker| marker.is_some()).collect())
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        let timer = PendingTimer(self.io().timer(ms));
        Box::pin(async move {
            let _ = JsFuture::from(timer.0.done()).await;
        })
    }
    async fn reconcile(&self) -> Result<(), JsValue> {
        self.runtime.clone().reconcile()?.await.map(drop)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.store.checkpoint(cursor as f64).await
    }
    fn stalled(&self) -> JsValue {
        self.io().stalled()
    }
    async fn start_commit(
        &self,
        transfers: &[<JsUploads as sync_platform::Content>::Transfer],
    ) -> Result<(), JsValue> {
        super::upload::start_all(transfers, "commit").await?;
        self.files.reset_aliases();
        Ok(())
    }
    fn check_upload(&self, path: &str) -> Result<(), JsValue> {
        self.uploads.context.policy.upload(path)
    }
    async fn send(
        &self,
        payload: Vec<Value>,
        dispatch: Dispatch,
    ) -> Result<Vec<commit::Reply>, JsValue> {
        let payload = encode(&payload)?;
        self.uploads.context.policy.check("push")?;
        let reply = dispatch
            .send(&self.owners, async || {
                self.socket
                    .request(SocketRequest::CommitMany, payload)
                    .await
            })
            .await?;
        let results: Vec<Value> = decode(&crate::platform::get(&reply, "results")?)?;
        self.files.headers(results)
    }

    fn forget(&self, id: &str) {
        self.uploads.context.cache.forget(id);
    }
    fn completed(&self, file: &File, revision: u64) -> Result<(), JsValue> {
        self.io()
            .events()
            .completed(encode(file.op())?, file.path(), revision as f64)
    }
    async fn progress(&self, snapshot: sync_runtime::pull::Progress) -> Result<(), JsValue> {
        self.runtime.progress(self.activity, &snapshot)
    }
}

use crate::scheduler::Run;

struct PendingTimer(Timer);
impl Drop for PendingTimer {
    fn drop(&mut self) {
        self.0.cancel();
    }
}

impl Io {
    pub(crate) async fn execute(
        &self,
        runtime: &Run,
        socket: &Socket,
        activity: u64,
        priority: Vec<String>,
        generation: u64,
    ) -> Result<PushResult, JsValue> {
        let limit = socket.file_limit();
        let workers = self
            .concurrency()
            .map(|n| if n.is_finite() { n as usize } else { 1 });
        let completed = runtime
            .engine
            .push(
                runtime,
                priority,
                workers,
                || runtime.progress(activity, &Progress::default().snapshot()),
                async || {
                    let blobs: &crate::blob::BlobFetch = self.as_ref();
                    blobs.vault_id("upload").await
                },
                |store, state, policy, vault| {
                    let writer =
                        local::Io::new(self.clone().into(), store.clone().into(), &runtime.budget);
                    let cache = runtime
                        .resources
                        .retry_cache(|| runtime.budget.create_retry_cache())?;
                    let uploads = JsUploads {
                        js: self.clone(),
                        cipher: writer.cipher()?,
                        context: Uploads {
                            cache,
                            vault,
                            policy: policy.clone(),
                        },
                    };
                    Ok(Adapter {
                        writer,
                        runtime,
                        state,
                        generation,
                        owners: runtime.io.owners(&store),
                        files: Vault::new(self.clone(), store.clone().into(), policy),
                        store,
                        uploads,
                        socket,
                        activity,
                        limit,
                    })
                },
            )
            .await?;
        if completed.blocked {
            runtime.app.notify_blocked()?;
        }
        Ok(completed.result)
    }
}
