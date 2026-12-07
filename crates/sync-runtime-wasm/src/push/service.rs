use super::{decode, encode, get};
use js_sys::{Array, Error, Function, Promise};
use sync_runtime::push::{Candidate, commit, prepare, service::*};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// Each file is an opaque JS reference. Its bytes, watch and reservation stay
// with the injected adapter. Only decisions and small headers cross as data.
#[wasm_bindgen]
extern "C" {
    pub type Io;
    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> crate::coordinator::Io;
    #[wasm_bindgen(method, getter)]
    fn store(this: &Io) -> super::acceptance::Store;
    #[wasm_bindgen(method, getter)]
    fn crypto(this: &Io) -> super::acceptance::Crypto;
    #[wasm_bindgen(method, catch)]
    fn interrupted(this: &Io) -> Result<bool, JsValue>;
    #[wasm_bindgen(method,catch,js_name=memoryWaiting)]
    fn pressure(this: &Io) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn read(this: &Io, priority: bool, ids: Array, limit: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, ms: u32) -> Promise;
    #[wasm_bindgen(method)]
    fn cancel(this: &Io);
    #[wasm_bindgen(method, catch)]
    async fn reconcile(this: &Io, files: Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn checkpoint(this: &Io, cursor: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn stalled(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &Io, file: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn size(this: &Io, file: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn block(this: &Io, file: &JsValue, bytes: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn stage(
        this: &Io,
        file: &JsValue,
        reuse: bool,
        retain: bool,
        replace: &Function,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Io, file: &JsValue, reason: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn release(this: &Io, file: &JsValue);
    #[wasm_bindgen(method, catch)]
    async fn verify(this: &Io, files: Array, check: &Function) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn send(this: &Io, files: Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn forget(this: &Io, id: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=endTransfer)]
    fn end(this: &Io, file: &JsValue, accepted: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn complete(this: &Io, file: &JsValue, revision: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn accepted(this: &Io, files: Array, revisions: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn repair(
        this: &Io,
        file: &JsValue,
        reply: usize,
        action: JsValue,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn progress(this: &Io) -> Result<(), JsValue>;
}

fn array(files: &[JsValue]) -> Array {
    files.iter().collect()
}

struct Adapter<'a> {
    state: &'a crate::coordinator::StateCoordinator,
    io: Io,
}

impl Upload for Adapter<'_> {
    type File = JsValue;
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    async fn open(&self, file: &JsValue) -> Result<Open, JsValue> {
        decode(&self.io.open(file).await?)
    }
    async fn size(&self, file: &JsValue) -> Result<Option<(prepare::Oversized, u64)>, JsValue> {
        decode(&self.io.size(file).await?)
    }
    async fn block(&self, file: &JsValue, bytes: Option<u64>) -> Result<(), JsValue> {
        self.io.block(file, encode(&bytes)?).await
    }
    async fn stage(&self, file: &JsValue, reuse: bool, retain: bool) -> Result<Staged, JsValue> {
        // The store must read the replacement base and write under the same watch.
        let replace = Closure::<dyn Fn(crate::local::Io, JsValue) -> Promise>::new(|io, input| {
            wasm_bindgen_futures::future_to_promise(async move {
                encode(&prepare::replace_changed(&io, decode(&input)?).await?)
            })
        });
        decode(
            &self
                .io
                .stage(file, reuse, retain, replace.as_ref().unchecked_ref())
                .await?,
        )
    }
    fn failed(&self, file: &JsValue, reason: &str) -> Result<(), JsValue> {
        self.io.failed(file, reason)
    }
    fn release(&self, file: &JsValue) {
        self.io.release(file)
    }
}

impl QueueIo for Adapter<'_> {
    fn interrupted(&self) -> Result<bool, JsValue> {
        self.io.interrupted()
    }
    fn memory_waiting(&self) -> Result<bool, JsValue> {
        self.io.pressure()
    }
    async fn read(
        &self,
        priority: bool,
        ids: Vec<String>,
        limit: usize,
    ) -> Result<Page<JsValue>, JsValue> {
        let page = self
            .io
            .read(
                priority,
                ids.into_iter().map(JsValue::from).collect(),
                limit,
            )
            .await?;
        let files = get(&page, "files")?.dyn_into::<Array>()?;
        let mut rows = Vec::with_capacity(files.length() as usize);
        for file in files.iter() {
            let mutation = get(&file, "mutation")?;
            let entry_id = decode(&get(&mutation, "entryId")?)?;
            let blocked = get(&mutation, "status")?.as_string().as_deref() == Some("blocked");
            rows.push((Candidate { entry_id, blocked }, file));
        }
        Ok(Page {
            rows,
            deferred: decode(&get(&page, "deferred")?)?,
        })
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        struct Timer<'a>(&'a Io);
        impl Drop for Timer<'_> {
            fn drop(&mut self) {
                self.0.cancel()
            }
        }
        let guard = Timer(&self.io);
        let timer = JsFuture::from(self.io.timer(ms));
        Box::pin(async move {
            let _ = timer.await;
            drop(guard)
        })
    }
    async fn reconcile(&self, files: &[JsValue]) -> Result<bool, JsValue> {
        decode(&self.io.reconcile(array(files)).await?)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.io.checkpoint(cursor as f64).await
    }
    fn stalled(&self) -> JsValue {
        self.io.stalled()
    }
}

impl Commit for Adapter<'_> {
    async fn verify(&self, files: &[JsValue]) -> Result<Vec<Option<Deferral>>, JsValue> {
        let check = Closure::wrap(Box::new(|current, present, other| {
            commit::verify_delete(current, present, other).map(str::to_owned)
        })
            as Box<dyn Fn(bool, bool, bool) -> Option<String>>);
        decode(
            &self
                .io
                .verify(array(files), check.as_ref().unchecked_ref())
                .await?,
        )
    }
    async fn send(&self, files: &[JsValue]) -> Result<Vec<commit::Reply>, JsValue> {
        decode(&self.io.send(array(files)).await?)
    }
    fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.io.forget(id)
    }
    fn end_transfer(&self, file: &JsValue, accepted: bool) -> Result<(), JsValue> {
        self.io.end(file, accepted)
    }
    fn complete(&self, file: &JsValue, revision: Option<u64>) -> Result<(), JsValue> {
        self.io.complete(file, encode(&revision)?)
    }
    async fn persist(&self, accepted: &[(JsValue, u64)]) -> Result<(), JsValue> {
        let files = accepted.iter().map(|(f, _)| f).collect();
        let revisions = encode(&accepted.iter().map(|(_, r)| r).collect::<Vec<_>>())?;
        let rows = self.io.accepted(files, revisions)?;
        super::acceptance::apply_accepted_push_batch(
            &self.state.0,
            &self.io.owners(),
            &self.io.store(),
            &self.io.crypto(),
            rows,
        )
        .await
    }
    async fn repair(
        &self,
        file: &JsValue,
        reply: usize,
        action: commit::Action,
    ) -> Result<bool, JsValue> {
        decode(&self.io.repair(file, reply, encode(&action)?).await?)
    }
    async fn progress(&self) -> Result<(), JsValue> {
        self.io.progress().await
    }
}

#[wasm_bindgen(typescript_custom_section)]
const PUSH: &str = "export function pushPending<F extends { mutation: import('../store/records').PendingMutationRow }>(state: StateCoordinator, io: import('./push-ports').PushIO<F>, cursor: bigint, priority: string[], concurrency?: number): Promise<import('./push-ports').PushSummary>;";

#[wasm_bindgen(js_name=pushPending, skip_typescript)]
pub async fn push_pending(
    state: &crate::coordinator::StateCoordinator,
    io: Io,
    cursor: u64,
    priority: Vec<String>,
    concurrency: Option<f64>,
) -> Result<JsValue, JsValue> {
    let workers = concurrency.map(|n| if n.is_finite() { n as usize } else { 1 });
    let report = PushService::new(cursor, priority, workers)
        .push_pending(&Adapter { state, io })
        .await?;
    encode(&report)
}
