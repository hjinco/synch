use super::{
    decode, encode,
    files::Vault,
    upload::{JsUploads, Uploads},
};
use crate::{connection::Socket, local, operations::Store};
use js_sys::Promise;
use serde_json::Value;
use sync_runtime::diagnostics::files::FileStatus::*;

use sync_runtime::local::Stat;

use sync_runtime::push::commit;
use sync_runtime::realtime::Request as SocketRequest;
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
    /// The stored spelling of a file at `path`, or null.
    #[wasm_bindgen(method, catch)]
    pub(super) async fn present(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,getter,js_name=copyWriter)]
    pub(super) fn copy_writer(this: &Io) -> Option<crate::vault::Writer>;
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
    fn writer(&self) -> &Self::Writer {
        &self.writer
    }
    fn owners(&self) -> &Self::Owners {
        &self.owners
    }
    fn store(&self) -> &Self::Store {
        &self.store
    }
    fn files(&self) -> &Self::Files {
        &self.files
    }
    fn limit(&self) -> u64 {
        self.limit
    }
    fn uploads(&self) -> &JsUploads {
        &self.uploads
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
        Ok(self.io().upload_log().transfer(path, size))
    }
    fn started(&self, file: &File) -> Result<(), JsValue> {
        self.io()
            .upload_log()
            .event(file.op(), file.path(), FileSyncStarted)
    }
    fn failed(&self, file: &File, reason: &str) -> Result<(), JsValue> {
        self.io()
            .upload_log()
            .event(file.op(), file.path(), FileSyncFailed { reason })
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
    type Payload = JsValue;
    fn encode(&self, rows: Vec<Value>) -> Result<JsValue, JsValue> {
        encode(&rows)
    }
    async fn send(&self, payload: JsValue) -> Result<Vec<commit::Reply>, JsValue> {
        let reply = self
            .socket
            .request(SocketRequest::CommitMany, payload)
            .await?;
        decode(&crate::platform::get(&reply, "results")?)
    }

    fn notify_blocked(&self) -> Result<(), JsValue> {
        self.runtime.app.notify_blocked()
    }
    fn completed(&self, file: &File, revision: u64) -> Result<(), JsValue> {
        self.io()
            .upload_log()
            .event(file.op(), file.path(), FileSyncCompleted { revision })
    }
    async fn progress(&self, snapshot: sync_runtime::Progress) -> Result<(), JsValue> {
        self.runtime
            .engine
            .report_progress(&self.runtime.app, self.activity, snapshot)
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
    pub(crate) fn workers(&self) -> Option<usize> {
        self.concurrency()
            .map(|n| if n.is_finite() { n as usize } else { 1 })
    }
    pub(crate) fn open<'a>(
        &self,
        runtime: &'a Run,
        socket: &'a Socket,
        upload: sync_runtime::application::Upload<Store, Run>,
    ) -> Result<impl sync_runtime::push::adapter::Host<Error = JsValue> + 'a, JsValue> {
        let sync_runtime::application::Upload {
            activity,
            limit,
            store,
            policy,
            vault,
        } = upload;
        let writer = local::Io::new(
            self.clone().into(),
            store.clone().into(),
            &runtime.live.budget,
        );
        let cache = runtime.live.retry_cache()?;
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
            owners: runtime.io.owners(&store),
            files: Vault::new(self.clone(), policy),
            store,
            uploads,
            socket,
            activity,
            limit,
        })
    }
}
