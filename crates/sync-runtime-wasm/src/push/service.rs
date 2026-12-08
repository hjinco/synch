use super::{decode, encode, get};
use js_sys::{Array, Error, Promise};
use serde_json::{Value, json};
use std::{
    cell::{OnceCell, RefCell},
    collections::HashMap,
    rc::Rc,
};
use sync_runtime::push::uploads::Transfer;
use sync_runtime::push::{Candidate, commit, prepare, service::*};
use sync_runtime::{
    Operation, coordinator::Store as _, local::Stat, mutation::Writer, push::workspace::*,
};
use sync_runtime::{mutation::Row, store::Query};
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
    /// The stored spelling of a file at `path`, or null.
    #[wasm_bindgen(method, catch)]
    async fn present(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    /// Whether the host can tell two spellings name one file.
    #[wasm_bindgen(method, getter)]
    fn aliases(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    fn fold(this: &Io, path: &str) -> String;
    #[wasm_bindgen(method, catch)]
    async fn exists(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=writeCopy)]
    async fn write_copy(this: &Io, from: &str, to: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &Io) -> f64;
    #[wasm_bindgen(method, catch)]
    fn conflict(this: &Io, id: &str, op: JsValue, path: &str, copy: JsValue)
    -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    fn rejection(this: &Io, code: &str, message: &str) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> crate::coordinator::Io;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<crate::crypto::SyncCipher, JsValue>;
    #[wasm_bindgen(method,catch,js_name=memoryWaiting)]
    fn pressure(this: &Io) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch, js_name=lookupMarkers)]
    async fn markers(this: &Io, ids: Array) -> Result<JsValue, JsValue>;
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
    /// The raw result rows of a commit request.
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

/// Host files plus the state of one push: the last commit's raw replies and
/// the alias spellings of local paths, read once per commit batch.
struct Vault {
    io: Io,
    tables: crate::store::Tables,
    replies: RefCell<Vec<Value>>,
    spellings: RefCell<Option<HashMap<String, Vec<String>>>>,
}

impl Vault {
    fn new(io: Io) -> Self {
        Self {
            tables: io.tables(),
            io,
            replies: RefCell::default(),
            spellings: RefCell::default(),
        }
    }

    /// The stored spelling of a local entry that names the same file as `path`.
    async fn alias(&self, path: &str) -> Result<Option<String>, JsValue> {
        if !self.io.aliases() {
            return Ok(None);
        }
        if self.spellings.borrow().is_none() {
            let locals: Vec<Row> = self.tables.query(Query::Locals).await?;
            let mut spellings: HashMap<String, Vec<String>> = HashMap::new();
            for path in locals
                .into_iter()
                .filter(|r| !r.deleted)
                .filter_map(|r| r.path)
            {
                spellings.entry(self.io.fold(&path)).or_default().push(path);
            }
            *self.spellings.borrow_mut() = Some(spellings);
        }
        let candidates = self
            .spellings
            .borrow()
            .as_ref()
            .and_then(|s| s.get(&self.io.fold(path)).cloned())
            .unwrap_or_default();
        for candidate in candidates {
            if decode::<bool>(&self.io.same(path, &candidate).await?)? {
                return Ok(Some(candidate));
            }
        }
        Ok(None)
    }

    /// Validates the header of every reply without coercing network values.
    /// A string revision must never clear a pending mutation or create a copy.
    fn headers(&self, results: Vec<Value>) -> Result<Vec<commit::Reply>, JsValue> {
        let headers = results.iter().map(reply_header).collect::<Vec<_>>();
        *self.replies.borrow_mut() = results;
        serde_json::from_value(Value::Array(headers))
            .map_err(|_| Error::new("Invalid push entry data").into())
    }
}

fn exact(value: &Value) -> Value {
    value
        .as_u64()
        .filter(|n| *n <= sync_runtime::MAX_SAFE_INTEGER)
        .map_or(Value::Null, Value::from)
}

fn reply_header(result: &Value) -> Value {
    let field = |name: &str| result.get(name).cloned().unwrap_or(Value::Null);
    let detail = |name: &str| match result.get(name) {
        Some(value) if !value.is_null() => value.clone(),
        _ => result
            .get("details")
            .and_then(|d| d.get(name))
            .cloned()
            .unwrap_or(Value::Null),
    };
    let mut header = json!({
        "mutationId": field("mutationId"),
        "entryId": field("entryId"),
        "status": field("status"),
    });
    if result.get("status").and_then(Value::as_str) == Some("accepted") {
        header["revision"] = exact(&field("revision"));
        header["cursor"] = exact(&field("cursor"));
    } else {
        header["code"] = field("code");
        header["expected"] = exact(&detail("expectedBaseRevision"));
        header["received"] = exact(&detail("receivedBaseRevision"));
    }
    header
}

impl Files for Vault {
    type Error = JsValue;
    fn device(&self, path: &str) -> Result<bool, JsValue> {
        self.io.device(path)
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        decode(&self.io.excluded(path).await?)
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        decode(&self.io.hidden(path).await?)
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        decode(&self.io.same(a, b).await?)
    }
    async fn lookup(&self, path: &str) -> Result<Presence, JsValue> {
        let Some(found) = decode::<Option<String>>(&self.io.present(path).await?)? else {
            return Ok(Presence {
                present: false,
                owner: None,
            });
        };
        let mut owner: Option<Row> = self.tables.query(Query::LocalAt(found.clone())).await?;
        if owner.is_none()
            && let Some(alias) = self.alias(&found).await?
        {
            owner = self.tables.query(Query::LocalAt(alias)).await?;
        }
        Ok(Presence {
            present: true,
            owner,
        })
    }
    async fn copy(&self, path: &str) -> Result<String, JsValue> {
        let at = crate::rules::local_time(self.io.now())?;
        let copy =
            sync_runtime::rules::available_conflict_copy(path, at, &(), async |name: &str| {
                decode::<bool>(&self.io.exists(name).await?)
            })
            .await?;
        self.io.write_copy(path, &copy).await?;
        Ok(copy)
    }
    fn conflict(
        &self,
        id: &str,
        op: Operation,
        path: &str,
        copy: Option<&str>,
    ) -> Result<(), JsValue> {
        self.io.conflict(id, encode(&op)?, path, encode(&copy)?)
    }
    fn rejected(&self, index: usize) -> JsValue {
        let replies = self.replies.borrow();
        match replies.get(index) {
            Some(reply) if reply.get("status").and_then(Value::as_str) == Some("rejected") => {
                let text = |name: &str| reply.get(name).and_then(Value::as_str).unwrap_or_default();
                self.io.rejection(text("code"), text("message"))
            }
            _ => Error::new("Invalid push repair").into(),
        }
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

    /// A host handle for a stored mutation. The host attaches upload state to it.
    fn handle(row: &Value) -> Result<JsValue, JsValue> {
        let handle = js_sys::Object::new();
        js_sys::Reflect::set(&handle, &"mutation".into(), &encode(row)?)?;
        Ok(handle.into())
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
    store: crate::store::Tables,
    files: Vault,
    limit: u64,
}
impl Adapter<'_> {
    fn workspace(
        &self,
    ) -> Workspace<'_, crate::store::Tables, crate::coordinator::Io, Vault, crate::local::Io> {
        Workspace {
            writer: &self.writer,
            state: self.state,
            owners: &self.owners,
            store: &self.store,
            files: &self.files,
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
            .files
            .io
            .cipher()?
            .open(&pending.encrypted_metadata, &context)
            .await?;
        self.files.io.open(&file.handle, encode(&metadata)?)?;
        let input = prepare::Input::new(decode(&mutation)?, metadata.path, metadata.hash);
        file.input
            .set(input)
            .map_err(|_| Error::new("Push file opened twice"))?;
        self.workspace()
            .open(file.input()?, self.files.io.check_hidden())
            .await
    }
    async fn size(&self, file: &Rc<File>) -> Result<Option<u64>, JsValue> {
        let Some((stat, bytes)) =
            decode::<Option<(Stat, u64)>>(&self.files.io.size(&file.handle).await?)?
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
        let slot: Slot = self.files.io.reserve(&file.handle).await?.unchecked_into();
        let upload = self
            .runtime
            .core
            .uploads
            .stage(&slot, &self.vault, blob, reuse, retain);
        self.workspace()
            .stage(input, upload, || self.files.io.release(&file.handle))
            .await
    }
    fn failed(&self, file: &Rc<File>, reason: &str) -> Result<(), JsValue> {
        self.files.io.failed(&file.handle, reason)
    }
    fn release(&self, file: &Rc<File>) {
        self.files.io.release(&file.handle)
    }
}

impl Adapter<'_> {
    /// Whether each entry has a deferred-file marker.
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, JsValue> {
        let ids = ids.iter().map(JsValue::from).collect();
        let found: Vec<Option<Value>> = decode(&self.files.io.markers(ids).await?)?;
        Ok(found.into_iter().map(|marker| marker.is_some()).collect())
    }
}

impl QueueIo for Adapter<'_> {
    fn interrupted(&self) -> Result<bool, JsValue> {
        (self.interrupt)()
    }
    fn memory_waiting(&self) -> Result<bool, JsValue> {
        self.files.io.pressure()
    }
    async fn deferred(&self, id: &str) -> Result<bool, JsValue> {
        Ok(self.markers(&[id.to_owned()]).await?.first() == Some(&true))
    }
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, Rc<File>)>, JsValue> {
        let row: Option<Value> = self.store.query(Query::Dirty(id.into())).await?;
        row.map(|row| File::candidate(File::handle(&row)?))
            .transpose()
    }
    async fn page(&self, ids: Vec<String>, limit: usize) -> Result<Page<Rc<File>>, JsValue> {
        let limit = Some(u32::try_from(limit).unwrap_or(u32::MAX));
        let rows: Vec<Value> = self
            .store
            .query(Query::Pending {
                limit,
                exclude: ids,
            })
            .await?;
        let entries = rows
            .iter()
            .map(|row| from_value::<String>(&row["entryId"]))
            .collect::<Result<Vec<_>, _>>()?;
        let found = if entries.is_empty() {
            vec![]
        } else {
            self.markers(&entries).await?
        };
        Ok(Page {
            rows: rows
                .iter()
                .map(|row| File::candidate(File::handle(row)?))
                .collect::<Result<_, _>>()?,
            deferred: entries
                .into_iter()
                .zip(found)
                .filter_map(|(id, deferred)| deferred.then_some(id))
                .collect(),
        })
    }
    fn delay(&self, ms: u32) -> std::pin::Pin<Box<dyn Future<Output = ()> + '_>> {
        struct Timer<'a>(&'a Io);
        impl Drop for Timer<'_> {
            fn drop(&mut self) {
                self.0.cancel()
            }
        }
        let guard = Timer(&self.files.io);
        let timer = JsFuture::from(self.files.io.timer(ms));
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
        self.files.io.checkpoint(cursor as f64).await
    }
    fn stalled(&self) -> JsValue {
        self.files.io.stalled()
    }
}

impl Commit for Adapter<'_> {
    type Verification = Dispatch;
    async fn verify(
        &self,
        files: &[Rc<File>],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), JsValue> {
        self.files.io.start_commit(array(files)).await?;
        self.files.spellings.borrow_mut().take();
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
        let payload = self.files.io.authorize(&handles)?;
        // No await between the last watch check and starting the wire request.
        if !dispatch.current() {
            return Err(self.owners.stale());
        }
        drop(dispatch);
        let results: Vec<Value> = decode(&self.files.io.send(payload).await?)?;
        self.files.headers(results)
    }
    fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.runtime.core.uploads.forget(&self.vault, id);
        self.files.io.forget(id)
    }
    fn end_transfer(&self, file: &Rc<File>, accepted: bool) -> Result<(), JsValue> {
        self.files.io.end(&file.handle, accepted)
    }
    fn complete(&self, file: &Rc<File>, revision: Option<u64>) -> Result<(), JsValue> {
        self.files.io.complete(&file.handle, encode(&revision)?)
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
            blobs.push(self.files.io.merge_base(&file.handle, now)?);
        }
        super::acceptance::apply_accepted_push_batch(
            self.state,
            &self.owners,
            &self.store,
            &self.files.io.cipher()?,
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
        self.files.io.progress().await
    }
}

use crate::operations::{Host, Operations, RuntimeContext};
use js_sys::Function;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').PushWork")]
    pub type PushWork;
    /// The server's maximum stored file size in bytes.
    #[wasm_bindgen(method, getter)]
    fn limit(this: &PushWork) -> JsValue;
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
                let cursor = super::exact(&pair.get(0))?;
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
                        store: io.tables(),
                        files: Vault::new(io),
                        limit: super::exact(&self.limit())?,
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

fn from_value<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T, JsValue> {
    T::deserialize(value).map_err(|_| Error::new("Invalid push entry data").into())
}
