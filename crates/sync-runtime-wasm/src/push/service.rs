use super::{decode, encode, get};
use js_sys::{Array, Error, Promise};
use std::{cell::OnceCell, rc::Rc};
use sync_runtime::push::uploads::Transfer;
use sync_runtime::push::{Candidate, commit, prepare, service::*};
use sync_runtime::{
    Operation, coordinator::Store as _, local::Stat, mutation::Writer, push::workspace::*,
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// Each file is an opaque JS reference. Its bytes and reservation stay
// with the injected adapter. Only decisions and small headers cross as data.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./push-ports').PushIO")]
    pub type Io;
    #[wasm_bindgen(method, getter)]
    fn writer(this: &Io) -> crate::local::Io;
    #[wasm_bindgen(method,getter,js_name=checkHidden)]
    fn check_hidden(this: &Io) -> bool;
    #[wasm_bindgen(method, catch)]
    fn device(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn excluded(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn hidden(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn same(this: &Io, a: &str, b: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn lookup(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn copy(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn conflict(this: &Io, id: &str, op: JsValue, path: &str, copy: JsValue)
    -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn rejected(this: &Io, index: usize) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> crate::coordinator::Io;
    #[wasm_bindgen(method, getter)]
    fn store(this: &Io) -> super::acceptance::Store;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<crate::crypto::SyncCipher, JsValue>;
    #[wasm_bindgen(method,catch,js_name=memoryWaiting)]
    fn pressure(this: &Io) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn deferred(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn pending(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn page(this: &Io, ids: Array, limit: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn timer(this: &Io, ms: u32) -> Promise;
    #[wasm_bindgen(method)]
    fn cancel(this: &Io);
    #[wasm_bindgen(method, catch)]
    async fn checkpoint(this: &Io, cursor: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn stalled(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn open(this: &Io, file: &JsValue, metadata: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn size(this: &Io, file: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn reserve(this: &Io, file: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,getter,js_name=vaultId)]
    fn vault(this: &Io) -> String;
    type Slot;
    #[wasm_bindgen(method, catch)]
    fn cached(this: &Slot) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn verify(this: &Slot, encrypt: bool) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn upload(this: &Slot) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn finish(this: &Slot, retain: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Io, file: &JsValue, reason: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn release(this: &Io, file: &JsValue);
    #[wasm_bindgen(method, catch, js_name=startCommit)]
    async fn start_commit(this: &Io, files: Array) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn authorize(this: &Io, files: &Array) -> Result<Array, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn send(this: &Io, files: Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn forget(this: &Io, id: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=endTransfer)]
    fn end(this: &Io, file: &JsValue, accepted: bool) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn complete(this: &Io, file: &JsValue, revision: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=mergeBase)]
    fn merge_base(this: &Io, file: &JsValue, at: f64) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn progress(this: &Io) -> Result<(), JsValue>;
}

impl Transfer for Slot {
    type Error = JsValue;
    fn cached(&self) -> Result<bool, JsValue> {
        self.cached()
    }
    async fn verify(&self, encrypt: bool) -> Result<UploadResult, JsValue> {
        decode(&self.verify(encrypt).await?)
    }
    async fn upload(&self) -> Result<UploadResult, JsValue> {
        decode(&self.upload().await?)
    }
    fn finish(&self, retain: bool) -> Result<(), JsValue> {
        self.finish(retain)
    }
}

impl Files for Io {
    type Error = JsValue;
    fn device(&self, path: &str) -> Result<bool, JsValue> {
        self.device(path)
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        decode(&self.excluded(path).await?)
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        decode(&self.hidden(path).await?)
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        decode(&self.same(a, b).await?)
    }
    async fn lookup(&self, path: &str) -> Result<Presence, JsValue> {
        decode(&self.lookup(path).await?)
    }
    async fn copy(&self, path: &str) -> Result<String, JsValue> {
        decode(&self.copy(path).await?)
    }
    fn conflict(
        &self,
        id: &str,
        op: Operation,
        path: &str,
        copy: Option<&str>,
    ) -> Result<(), JsValue> {
        self.conflict(id, encode(&op)?, path, encode(&copy)?)
    }
    fn rejected(&self, index: usize) -> JsValue {
        self.rejected(index)
    }
}

struct File {
    handle: JsValue,
    input: OnceCell<prepare::Input>,
}
impl File {
    fn candidate(handle: JsValue) -> Result<(Candidate, Rc<Self>), JsValue> {
        let mutation = get(&handle, "mutation")?;
        let entry_id = decode(&get(&mutation, "entryId")?)?;
        let blocked = get(&mutation, "status")?.as_string().as_deref() == Some("blocked");
        Ok((
            Candidate { entry_id, blocked },
            Rc::new(Self {
                handle,
                input: OnceCell::new(),
            }),
        ))
    }

    fn input(&self) -> Result<&prepare::Input, JsValue> {
        self.input
            .get()
            .ok_or_else(|| Error::new("Missing authenticated push metadata").into())
    }
}
fn array(files: &[Rc<File>]) -> Array {
    files.iter().map(|f| &f.handle).collect()
}

struct Adapter<'a> {
    writer: crate::local::Io,
    runtime: &'a RuntimeContext,
    vault: String,
    state: &'a sync_runtime::coordinator::Coordinator,
    interrupt: &'a dyn Fn() -> Result<bool, JsValue>,
    owners: crate::coordinator::Io,
    store: super::acceptance::Store,
    io: Io,
    limit: u64,
}
impl Adapter<'_> {
    fn workspace(
        &self,
    ) -> Workspace<'_, super::acceptance::Store, crate::coordinator::Io, Io, crate::local::Io> {
        Workspace {
            writer: &self.writer,
            state: self.state,
            owners: &self.owners,
            store: &self.store,
            files: &self.io,
            limit: self.limit,
        }
    }
}

impl Upload for Adapter<'_> {
    type File = Rc<File>;
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    async fn open(&self, file: &Rc<File>) -> Result<Open, JsValue> {
        let mutation = get(&file.handle, "mutation")?;
        let pending: sync_runtime::mutation::Pending = decode(&mutation)?;
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        let metadata = self
            .io
            .cipher()?
            .open(&pending.encrypted_metadata, &context)
            .await?;
        self.io.open(&file.handle, encode(&metadata)?)?;
        let input = prepare::Input::new(decode(&mutation)?, metadata.path, metadata.hash);
        file.input
            .set(input)
            .map_err(|_| Error::new("Push file opened twice"))?;
        self.workspace()
            .open(file.input()?, self.io.check_hidden())
            .await
    }
    async fn size(&self, file: &Rc<File>) -> Result<Option<u64>, JsValue> {
        let Some((stat, bytes)) =
            decode::<Option<(Stat, u64)>>(&self.io.size(&file.handle).await?)?
        else {
            return Ok(None);
        };
        self.workspace().oversized(file.input()?, stat, bytes).await
    }
    async fn block(&self, file: &Rc<File>, bytes: Option<u64>) -> Result<(), JsValue> {
        self.workspace().block(file.input()?.request(), bytes).await
    }
    async fn stage(&self, file: &Rc<File>, reuse: bool, retain: bool) -> Result<Staged, JsValue> {
        let input = file.input()?;
        let blob = input
            .blob_id()
            .ok_or_else(|| Error::new("Missing upload identity"))?;
        let slot: Slot = self.io.reserve(&file.handle).await?.unchecked_into();
        let upload = self
            .runtime
            .core
            .uploads
            .stage(&slot, &self.vault, blob, reuse, retain);
        self.workspace()
            .stage(input, upload, || self.io.release(&file.handle))
            .await
    }
    fn failed(&self, file: &Rc<File>, reason: &str) -> Result<(), JsValue> {
        self.io.failed(&file.handle, reason)
    }
    fn release(&self, file: &Rc<File>) {
        self.io.release(&file.handle)
    }
}

impl QueueIo for Adapter<'_> {
    fn interrupted(&self) -> Result<bool, JsValue> {
        (self.interrupt)()
    }
    fn memory_waiting(&self) -> Result<bool, JsValue> {
        self.io.pressure()
    }
    async fn deferred(&self, id: &str) -> Result<bool, JsValue> {
        decode(&self.io.deferred(id).await?)
    }
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, Rc<File>)>, JsValue> {
        let file = self.io.pending(id).await?;
        if file.is_null() {
            Ok(None)
        } else {
            File::candidate(file).map(Some)
        }
    }
    async fn page(&self, ids: Vec<String>, limit: usize) -> Result<Page<Rc<File>>, JsValue> {
        let page = self
            .io
            .page(ids.into_iter().map(JsValue::from).collect(), limit)
            .await?;
        let files = get(&page, "files")?.dyn_into::<Array>()?;
        Ok(Page {
            rows: files
                .iter()
                .map(File::candidate)
                .collect::<Result<_, _>>()?,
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
    async fn reconcile(&self, files: &[Rc<File>]) -> Result<bool, JsValue> {
        self.runtime.clone().reconcile()?.await?;
        for file in files {
            if self.store.current(file.input()?.request()).await?.is_some() {
                return Ok(false);
            }
        }
        Ok(true)
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.io.checkpoint(cursor as f64).await
    }
    fn stalled(&self) -> JsValue {
        self.io.stalled()
    }
}

impl Commit for Adapter<'_> {
    type Verification = Dispatch;
    async fn verify(
        &self,
        files: &[Rc<File>],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), JsValue> {
        self.io.start_commit(array(files)).await?;
        let inputs = files
            .iter()
            .map(|f| f.input())
            .collect::<Result<Vec<_>, _>>()?;
        self.workspace().verify(&inputs).await
    }
    async fn send(
        &self,
        files: &[Rc<File>],
        dispatch: Dispatch,
    ) -> Result<Vec<commit::Reply>, JsValue> {
        let handles = array(files);
        let payload = self.io.authorize(&handles)?;
        // No await between the last watch check and starting the wire request.
        if !dispatch.current() {
            return Err(self.owners.stale());
        }
        drop(dispatch);
        decode(&self.io.send(payload).await?)
    }
    fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.runtime.core.uploads.forget(&self.vault, id);
        self.io.forget(id)
    }
    fn end_transfer(&self, file: &Rc<File>, accepted: bool) -> Result<(), JsValue> {
        self.io.end(&file.handle, accepted)
    }
    fn complete(&self, file: &Rc<File>, revision: Option<u64>) -> Result<(), JsValue> {
        self.io.complete(&file.handle, encode(&revision)?)
    }
    async fn persist(&self, accepted: &[(Rc<File>, u64)]) -> Result<(), JsValue> {
        let mut rows = Vec::with_capacity(accepted.len());
        let mut blobs = Vec::with_capacity(accepted.len());
        for (file, revision) in accepted {
            let now = self.writer.now();
            rows.push(sync_runtime::push::acceptance::Acknowledgement::new(
                file.input()?,
                *revision,
                now as u64,
            ));
            blobs.push(self.io.merge_base(&file.handle, now)?);
        }
        super::acceptance::apply_accepted_push_batch(
            self.state,
            &self.owners,
            &self.store,
            &self.io.cipher()?,
            &rows,
            blobs,
        )
        .await
    }
    async fn repair(
        &self,
        file: &Rc<File>,
        reply: usize,
        action: commit::Action,
    ) -> Result<bool, JsValue> {
        self.workspace().repair(file.input()?, reply, action).await
    }
    async fn progress(&self) -> Result<(), JsValue> {
        self.io.progress().await
    }
}

use crate::operations::{Host, Operations, RuntimeContext};
use js_sys::Function;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').PushWork")]
    pub type PushWork;
    #[wasm_bindgen(method, getter)]
    fn limit(this: &PushWork) -> u64;
    #[wasm_bindgen(method, getter)]
    fn concurrency(this: &PushWork) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    async fn open(this: &PushWork) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn finish(this: &PushWork, blocked: Option<bool>) -> Result<(), JsValue>;
}

impl PushWork {
    pub(crate) async fn execute(
        &self,
        runtime: &RuntimeContext,
        state: &sync_runtime::coordinator::Coordinator,
        priority: Vec<String>,
        interrupt: impl Fn() -> Result<bool, JsValue>,
    ) -> Result<PushResult, JsValue> {
        let workers = self
            .concurrency()
            .map(|n| if n.is_finite() { n as usize } else { 1 });
        let result = runtime
            .core
            .push(runtime, priority, workers, async || {
                let pair = Array::from(&self.open().await?);
                let cursor = decode(&pair.get(0))?;
                let io: Io = pair.get(1).unchecked_into();
                Ok((
                    cursor,
                    Adapter {
                        writer: io.writer(),
                        runtime,
                        vault: io.vault(),
                        state,
                        interrupt: &interrupt,
                        owners: io.owners(),
                        store: io.store(),
                        io,
                        limit: self.limit(),
                    },
                ))
            })
            .await;
        // Always release the per-push key. Only successful pushes seal progress.
        self.finish(result.as_ref().ok().map(|report| report.blocked))
            .await?;
        Ok(result?.result)
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=pushPending,unchecked_return_type="import('./push-ports').PushPendingMutationsResult")]
    pub async fn push_pending(
        &self,
        host: &Host,
        state: &crate::coordinator::StateCoordinator,
        work: PushWork,
        priority: Vec<String>,
        #[wasm_bindgen(unchecked_param_type = "(() => boolean) | undefined")] interrupt: Option<
            Function,
        >,
    ) -> Result<JsValue, JsValue> {
        encode(
            &work
                .execute(&self.bind(host), &state.0, priority, || match &interrupt {
                    Some(check) => Ok(check.call0(&JsValue::UNDEFINED)?.is_truthy()),
                    None => Ok(false),
                })
                .await?,
        )
    }
}
