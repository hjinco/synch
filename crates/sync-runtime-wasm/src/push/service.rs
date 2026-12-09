use super::{
    decode, encode,
    files::Vault,
    upload::{JsUploads, UploadHost},
};
use crate::platform::FileEvents;
use crate::{
    connection::Socket,
    local::OperationKeys,
    operations::{Store, report},
};
use js_sys::{Array, Error, Function, Promise};
use serde_json::Value;
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_runtime::push::payload::{self, Upload as Content};
use sync_runtime::push::progress::Progress;
use sync_runtime::push::{Candidate, commit, prepare, service::*};
use sync_runtime::{
    coordinator::Store as _,
    local::Stat,
    mutation::{Row, Writer},
    push::workspace::*,
    store::Query,
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

// Rust holds each file's mutation and upload. The host supplies vault,
// session and diagnostic primitives. File bytes stay in host buffers.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = FileEvents, typescript_type = "import('./host/uploads').PushIO")]
    pub type Io;
    #[wasm_bindgen(method, getter)]
    fn writer(this: &Io) -> crate::local::Io;
    #[wasm_bindgen(method,getter,js_name=checkHidden)]
    fn check_hidden(this: &Io) -> bool;
    #[wasm_bindgen(method, catch)]
    pub(super) fn device(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(super) async fn excluded(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(super) async fn hidden(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(super) async fn same(this: &Io, a: &str, b: &str) -> Result<JsValue, JsValue>;
    /// The stored spelling of a file at `path`, or null.
    #[wasm_bindgen(method, catch)]
    pub(super) async fn present(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    /// Whether the host can tell two spellings name one file.
    #[wasm_bindgen(method, getter)]
    pub(super) fn aliases(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    pub(super) fn fold(this: &Io, path: &str) -> String;
    #[wasm_bindgen(method, catch)]
    pub(super) async fn exists(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=writeCopy)]
    pub(super) async fn write_copy(this: &Io, from: &str, to: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    pub(super) fn now(this: &Io) -> f64;
    #[wasm_bindgen(method, catch)]
    pub(super) fn conflict(
        this: &Io,
        id: &str,
        op: JsValue,
        path: &str,
        copy: JsValue,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method)]
    pub(super) fn rejection(this: &Io, code: &str, message: &str) -> JsValue;
    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> crate::coordinator::Io;
    #[wasm_bindgen(method, getter)]
    pub(super) fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method, getter)]
    fn uploads(this: &Io) -> UploadHost;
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
    /// The file's stat, or null when the host cannot stat files.
    #[wasm_bindgen(method, catch)]
    async fn stat(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    /// The file's size, or null when the host cannot read sizes alone.
    #[wasm_bindgen(method, catch, js_name=fileSize)]
    async fn file_size(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method,getter,js_name=vaultId)]
    fn vault(this: &Io) -> String;
    /// Throws when the device file selection no longer allows `path`.
    #[wasm_bindgen(method, catch)]
    fn allowed(this: &Io, path: &str) -> Result<(), JsValue>;
    /// The raw result rows of a commit request.
    #[wasm_bindgen(method, catch, js_name=commitMutations)]
    async fn commit(this: &Socket, files: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn cache(this: &Io) -> Result<crate::memory::UploadCache, JsValue>;
}

type FileUpload = Content<JsUploads>;

struct File {
    /// The stored mutation. The commit payload copies its exact values.
    row: Value,
    input: OnceCell<prepare::Input>,
    /// The plaintext size known before reading, from a stat or the entry.
    plaintext_bytes: RefCell<Option<f64>>,
    upload: RefCell<Option<Rc<FileUpload>>>,
}
impl File {
    fn candidate(row: Value) -> Result<(Candidate, Rc<Self>), JsValue> {
        let entry_id = from_value(&row["entryId"])?;
        let blocked = row["status"].as_str() == Some("blocked");
        Ok((
            Candidate { entry_id, blocked },
            Rc::new(Self {
                row,
                input: OnceCell::new(),
                plaintext_bytes: RefCell::default(),
                upload: RefCell::default(),
            }),
        ))
    }

    fn input(&self) -> Result<&prepare::Input, JsValue> {
        self.input
            .get()
            .ok_or_else(|| Error::new("Missing authenticated push metadata").into())
    }

    fn mutation_id(&self) -> Result<String, JsValue> {
        from_value(&self.row["mutationId"])
    }

    fn op(&self) -> Result<JsValue, JsValue> {
        encode(&self.row["op"])
    }

    /// Diagnostics name the file only after its metadata is authenticated.
    fn path(&self) -> &str {
        self.input
            .get()
            .map_or("<unavailable>", |input| input.path())
    }

    fn upload(&self) -> Option<Rc<FileUpload>> {
        self.upload.borrow().clone()
    }

    fn payload(&self) -> Value {
        let mut payload = serde_json::Map::new();
        for key in [
            "mutationId",
            "entryId",
            "op",
            "baseRevision",
            "blobId",
            "encryptedMetadata",
        ] {
            payload.insert(
                key.into(),
                self.row.get(key).cloned().unwrap_or(Value::Null),
            );
        }
        Value::Object(payload)
    }
}

struct Adapter<'a> {
    writer: OperationKeys,
    runtime: &'a Run,
    vault: String,
    state: &'a sync_runtime::coordinator::Coordinator,
    generation: u64,
    owners: crate::coordinator::Io,
    store: crate::store::Tables,
    files: Vault,
    uploads: JsUploads,
    socket: &'a Socket,
    report: &'a Function,
    progress: &'a Progress,
    limit: u64,
}
impl Adapter<'_> {
    fn workspace(
        &self,
    ) -> Workspace<'_, crate::store::Tables, crate::coordinator::Io, Vault, crate::local::Io> {
        Workspace {
            writer: &self.writer.0,
            state: self.state,
            owners: &self.owners,
            store: &self.store,
            files: &self.files,
            limit: self.limit,
        }
    }

    fn io(&self) -> &Io {
        &self.files.io
    }

    /// Whether each entry has a deferred-file marker.
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>, JsValue> {
        let ids = ids.iter().map(JsValue::from).collect();
        let found: Vec<Option<Value>> = decode(&self.io().markers(ids).await?)?;
        Ok(found.into_iter().map(|marker| marker.is_some()).collect())
    }
}

impl Upload for Adapter<'_> {
    type File = Rc<File>;
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    async fn open(&self, file: &Rc<File>) -> Result<Open, JsValue> {
        let pending: sync_runtime::mutation::Pending = from_value(&file.row)?;
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        let metadata = self
            .uploads
            .cipher
            .open(&pending.encrypted_metadata, &context)
            .await?;
        self.progress
            .register(file.mutation_id()?)
            .map_err(Error::new)?;
        self.io().started(file.op()?, &metadata.path)?;
        let input = prepare::Input::new(from_value(&file.row)?, metadata.path, metadata.hash);
        file.input
            .set(input)
            .map_err(|_| Error::new("Push file opened twice"))?;
        self.workspace()
            .open(file.input()?, self.io().check_hidden())
            .await
    }
    async fn size(&self, file: &Rc<File>) -> Result<Option<u64>, JsValue> {
        let input = file.input()?;
        let path = input.path();
        let stat: Option<Stat> = decode(&self.io().stat(path).await?)?;
        let plaintext = match &stat {
            Some(stat) => Some(stat.size),
            None => match decode::<Option<f64>>(&self.io().file_size(path).await?)? {
                Some(size) => Some(size),
                None => self
                    .store
                    .query::<Option<Row>>(Query::Entry(input.entry_id().into()))
                    .await?
                    .and_then(|row| row.local_size),
            },
        };
        *file.plaintext_bytes.borrow_mut() = plaintext;
        let Some(stat) = stat else {
            return Ok(None);
        };
        let stored = payload::sizes(stat.size).stored_bytes;
        self.workspace().oversized(input, stat, stored).await
    }
    async fn block(&self, file: &Rc<File>, bytes: Option<u64>) -> Result<(), JsValue> {
        self.workspace().block(file.input()?.request(), bytes).await
    }
    async fn stage(&self, file: &Rc<File>, reuse: bool, retain: bool) -> Result<Staged, JsValue> {
        let input = file.input()?;
        let missing = || Error::new("Missing upload identity");
        let blob = input.blob_id().ok_or_else(missing)?;
        let hash = input.hash().ok_or_else(missing)?;
        let metadata: String = from_value(&file.row["encryptedMetadata"])?;
        let plaintext_bytes = *file.plaintext_bytes.borrow();
        let transfer = self.uploads.js.transfer(input.path(), plaintext_bytes)?;
        let request = payload::Request {
            path: input.path(),
            blob_id: blob,
            hash,
            metadata: &metadata,
            plaintext_bytes,
            limit: self.limit,
        };
        let upload = Rc::new(Content::reserve(self.uploads.clone(), request, transfer).await?);
        *file.upload.borrow_mut() = Some(upload.clone());
        let staged = self.runtime.engine.core.uploads.stage(
            upload.as_ref(),
            &self.vault,
            blob,
            reuse,
            retain,
        );
        self.workspace()
            .stage(input, staged, || self.release(file))
            .await
    }
    fn failed(&self, file: &Rc<File>, reason: &str) -> Result<(), JsValue> {
        self.io().failed(file.op()?, file.path(), reason)
    }
    fn release(&self, file: &Rc<File>) {
        if let Some(upload) = file.upload.borrow_mut().take() {
            upload.release();
        }
    }
}

impl QueueIo for Adapter<'_> {
    fn interrupted(&self) -> Result<bool, JsValue> {
        Ok(self
            .runtime
            .engine
            .core
            .schedule
            .borrow()
            .should_yield_push(self.generation))
    }
    fn memory_waiting(&self) -> Result<bool, JsValue> {
        Ok(self.uploads.context.budget.pending() != 0)
    }
    async fn deferred(&self, id: &str) -> Result<bool, JsValue> {
        Ok(self.markers(&[id.to_owned()]).await?.first() == Some(&true))
    }
    async fn pending(&self, id: &str) -> Result<Option<(Candidate, Rc<File>)>, JsValue> {
        let row: Option<Value> = self.store.query(Query::Dirty(id.into())).await?;
        row.map(File::candidate).transpose()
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
                .into_iter()
                .map(File::candidate)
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
        let guard = Timer(self.io());
        let timer = JsFuture::from(self.io().timer(ms));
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
        self.io().checkpoint(cursor as f64).await
    }
    fn stalled(&self) -> JsValue {
        self.io().stalled()
    }
}

impl Commit for Adapter<'_> {
    type Verification = Dispatch;
    async fn verify(
        &self,
        files: &[Rc<File>],
    ) -> Result<(Vec<Option<Deferral>>, Dispatch), JsValue> {
        let transfers: Vec<_> = files
            .iter()
            .filter_map(|file| file.upload())
            .map(|upload| upload.transfer.clone())
            .collect();
        super::upload::start_all(&transfers, "commit").await?;
        self.files.reset_aliases();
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
        for file in files {
            self.io().allowed(file.input()?.path())?;
        }
        let payload = encode(&files.iter().map(|file| file.payload()).collect::<Vec<_>>())?;
        // No await between the last watch check and starting the wire request.
        if !dispatch.current() {
            return Err(self.owners.stale());
        }
        drop(dispatch);
        let reply = self.socket.commit(payload).await?;
        let results: Vec<Value> = decode(&crate::platform::get(&reply, "results")?)?;
        self.files.headers(results)
    }
    fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.runtime.engine.core.uploads.forget(&self.vault, id);
        self.uploads.context.forget(id);
        Ok(())
    }
    fn end_transfer(&self, file: &Rc<File>, accepted: bool) -> Result<(), JsValue> {
        use sync_platform::Content as _;
        if let Some(upload) = file.upload() {
            self.uploads.end(&upload.transfer, "commit", accepted);
        }
        Ok(())
    }
    fn complete(&self, file: &Rc<File>, revision: Option<u64>) -> Result<(), JsValue> {
        self.progress
            .complete(file.mutation_id()?)
            .map_err(Error::new)?;
        match revision {
            Some(revision) => self
                .io()
                .completed(file.op()?, file.path(), revision as f64),
            None => Ok(()),
        }
    }
    async fn persist(&self, accepted: &[(Rc<File>, u64)]) -> Result<(), JsValue> {
        let mut rows = Vec::with_capacity(accepted.len());
        let mut blobs = Vec::with_capacity(accepted.len());
        for (file, revision) in accepted {
            let now = self.writer.0.now();
            let input = file.input()?;
            rows.push(sync_runtime::push::acceptance::Acknowledgement::new(
                input, *revision, now as u64,
            ));
            blobs.push(merge_base(file, now)?);
        }
        super::acceptance::apply_accepted_push_batch(
            self.state,
            &self.owners,
            &self.store,
            &self.uploads.cipher,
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
        report(self.report, "push", &self.progress.snapshot()).await
    }
}

/// The uploaded ciphertext, kept as the next merge base.
fn merge_base(file: &File, cached_at: f64) -> Result<JsValue, JsValue> {
    let (Some(upload), Ok(input)) = (file.upload(), file.input()) else {
        return Ok(JsValue::NULL);
    };
    let (Some(bytes), Some(blob), Some(hash)) =
        (upload.ciphertext(), input.blob_id(), input.hash())
    else {
        return Ok(JsValue::NULL);
    };
    let row = js_sys::Object::new();
    let set = |key: &str, value: &JsValue| js_sys::Reflect::set(&row, &key.into(), value);
    set("blobId", &blob.into())?;
    set("hash", &hash.into())?;
    set("encryptedBytes", &bytes.0)?;
    set("role", &"remote".into())?;
    set("refEntryId", &input.entry_id().into())?;
    set("cachedAt", &cached_at.into())?;
    Ok(row.into())
}

use crate::scheduler::Run;

#[wasm_bindgen]
extern "C" {
    pub type PushHost;
    #[wasm_bindgen(method, getter)]
    fn concurrency(this: &PushHost) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    fn version(this: &PushHost) -> Result<Option<f64>, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn authorize(this: &PushHost, socket: &Socket) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=getCursor)]
    async fn cursor(this: &Store) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn open(
        this: &PushHost,
        store: &Store,
        vault: &JsValue,
        version: Option<f64>,
    ) -> Result<Io, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn blocked(this: &PushHost) -> Result<(), JsValue>;
}

impl PushHost {
    pub(crate) async fn execute(
        &self,
        runtime: &Run,
        socket: &Socket,
        callback: &Function,
        priority: Vec<String>,
        generation: u64,
    ) -> Result<PushResult, JsValue> {
        let epoch = runtime.engine.core.store_epoch();
        let store = runtime.store()?;
        let state = runtime.state()?;
        let limit = super::exact(&socket.file_limit())?;
        let workers = self
            .concurrency()
            .map(|n| if n.is_finite() { n as usize } else { 1 });
        let progress = Progress::default();
        let completed = runtime
            .engine
            .core
            .push(runtime, priority, workers, async || {
                report(callback, "push", &progress.snapshot()).await?;
                runtime.check_store_for(epoch, "push")?;
                let version = self.version()?;
                let vault = self.authorize(socket).await?;
                runtime.check_store_for(epoch, "push")?;
                let cursor = super::exact(&store.cursor().await?)?;
                runtime.check_store_for(epoch, "push")?;
                let io = self.open(&store, &vault, version)?;
                let writer = OperationKeys(io.writer());
                let uploads = JsUploads::new(io.uploads(), writer.0.cipher()?, io.cache()?);
                Ok((
                    cursor,
                    Adapter {
                        writer,
                        runtime,
                        vault: io.vault(),
                        state: &state,
                        generation,
                        owners: io.owners(),
                        store: io.tables(),
                        files: Vault::new(io),
                        uploads,
                        socket,
                        report: callback,
                        progress: &progress,
                        limit,
                    },
                ))
            })
            .await?;
        progress.seal();
        report(callback, "push", &progress.snapshot()).await?;
        if completed.blocked {
            self.blocked()?;
        }
        Ok(completed.result)
    }
}

fn from_value<T: serde::de::DeserializeOwned>(value: &Value) -> Result<T, JsValue> {
    T::deserialize(value).map_err(|_| Error::new("Invalid push entry data").into())
}
