use super::{decode, encode, upload::JsUploads};
use crate::{connection::Socket, local, operations::Store};
use js_sys::Promise;
use sync_runtime::Operation;
use sync_runtime::diagnostics::files::FileStatus;

use sync_vault_store::Stat;

use sync_runtime::push::{commit, v2};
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
        extends = crate::platform::VaultFiles,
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

struct Adapter<'a> {
    writer: local::Io,
    runtime: &'a Run,

    owners: crate::coordinator::Owners,
    store: Store,
    io: Io,
    uploads: JsUploads,
    socket: &'a Socket,
}

impl sync_runtime::push::adapter::Host for Adapter<'_> {
    type Error = JsValue;
    type Uploads = JsUploads;
    type Store = crate::store::Tables;
    type Owners = crate::coordinator::Owners;
    type Files = Io;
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
        &self.io
    }
    fn uploads(&self) -> &JsUploads {
        &self.uploads
    }
    fn check_hidden(&self) -> bool {
        self.io.check_hidden()
    }
    async fn stat(&self, path: &str) -> Result<Option<Stat>, JsValue> {
        decode(&self.io.stat(path).await?)
    }
    async fn file_size(&self, path: &str) -> Result<Option<f64>, JsValue> {
        decode(&self.io.file_size(path).await?)
    }
    fn transfer(
        &self,
        path: &str,
        size: Option<f64>,
    ) -> Result<<JsUploads as sync_content::ports::Stages<JsValue>>::Transfer, JsValue> {
        Ok(self.io.upload_log().transfer(path, size))
    }
    fn event(
        &self,
        operation: Operation,
        path: &str,
        status: FileStatus<'_>,
    ) -> Result<(), JsValue> {
        self.io.upload_log().event(operation, path, status)
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        let timer = PendingTimer(self.io.timer(ms));
        Box::pin(async move {
            let _ = JsFuture::from(timer.0.done()).await;
        })
    }
    fn stalled(&self) -> JsValue {
        self.io.stalled()
    }
    type Payload = JsValue;
    fn encode_v2(&self, rows: &[v2::WireMutation<'_>]) -> Result<JsValue, JsValue> {
        encode(&rows)
    }
    async fn send(
        &self,
        request: SocketRequest,
        payload: JsValue,
    ) -> Result<Vec<commit::Reply>, JsValue> {
        let reply = self.socket.request(request, payload).await?;
        Ok(decode::<commit::BatchReply>(&reply)?.results)
    }

    fn notify_blocked(&self) -> Result<(), JsValue> {
        self.runtime.app.notify_blocked()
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
            store,
            policy,
            vault,
        } = upload;
        let writer = local::Io::new(self.clone().into(), store.clone(), &runtime.live.budget);
        let context = runtime.live.upload_content(socket, vault, policy)?;
        let uploads = JsUploads {
            js: self.clone(),
            cipher: writer.cipher()?,
            context: super::upload::Uploads {
                content: context,
                run: runtime.clone(),
            },
        };
        Ok(Adapter {
            writer,
            runtime,
            owners: runtime.io.owners(&store),
            io: self.clone(),
            store,
            uploads,
            socket,
        })
    }
}
