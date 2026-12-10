//! Store operations decided in Rust. Hosts read records with the lookups a
//! plan names and, for writes, call `decide` synchronously in the same
//! transaction.

use crate::local::{decode, encode};
use js_sys::{Array, Promise};
use serde::de::DeserializeOwned;
use sync_runtime::store::connection::{self, Connection};
use sync_runtime::store::{self, Invalid, Lookup, Op, Plan, Query, Record};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen(js_name=createEmptyEntryRecord,unchecked_return_type="import('./store/entry-record').EntryRecord")]
pub fn empty_entry(entry_id: &js_sys::JsString) -> Result<JsValue, JsValue> {
    // Keep the caller's exact JS identifier, including any unpaired UTF-16 units.
    let row = encode(&Record::default())?;
    js_sys::Reflect::set(&row, &"entryId".into(), entry_id)?;
    Ok(row)
}

#[wasm_bindgen]
extern "C" {
    type ReadPromise;
    #[wasm_bindgen(method,catch,js_name=then)]
    fn answer(this: &ReadPromise, callback: js_sys::Function) -> Result<Promise, JsValue>;

    /// A host store. Rust reads and writes its records directly.
    #[wasm_bindgen(typescript_type = "import('./store/ports').SyncEntryTables")]
    #[derive(Clone)]
    pub type Tables;
    #[wasm_bindgen(method, catch, js_name = readEntries)]
    fn read_entries(this: &Tables, lookups: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = transactEntries)]
    fn transact_entries(
        this: &Tables,
        reads: JsValue,
        decide: &js_sys::Function,
    ) -> Result<Promise, JsValue>;
}

/// A JS error. The core needs an error type it can build from `Invalid`.
pub struct Failure(pub JsValue);

impl From<Failure> for JsValue {
    fn from(error: Failure) -> Self {
        error.0
    }
}

impl From<JsValue> for Failure {
    fn from(error: JsValue) -> Self {
        Self(error)
    }
}

impl From<Invalid> for Failure {
    fn from(error: Invalid) -> Self {
        Self(invalid(error))
    }
}

impl store::Tables for Tables {
    type Error = Failure;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, Failure> {
        let promise = self
            .read_entries(encode(lookups).map_err(Failure)?)
            .map_err(Failure)?;
        decode(JsFuture::from(promise).await.map_err(Failure)?).map_err(Failure)
    }
    async fn transact(&self, plan: Plan) -> Result<bool, Failure> {
        self.transact_with(plan, |_| {
            Err(js_sys::Error::new("Missing transaction blob").into())
        })
        .await
    }
}

fn borrowed_blob_record(blob: &JsValue) -> Result<JsValue, JsValue> {
    if blob.is_null() || blob.is_undefined() {
        return Err(js_sys::Error::new("Missing transaction blob").into());
    }
    let get = |key: &str| js_sys::Reflect::get(blob, &key.into());
    let or = |value: JsValue, fallback: JsValue| {
        if value.is_null() || value.is_undefined() {
            fallback
        } else {
            value
        }
    };
    let record = js_sys::Object::new();
    let encrypted = get("encryptedBytes")?;
    // Copy only accepted host views, directly in JS and inside the transaction.
    let encrypted = js_sys::Uint8Array::new(&encrypted);
    js_sys::Reflect::set(&record, &"encryptedBytes".into(), &encrypted)?;
    for key in ["blobId", "hash", "cachedAt"] {
        js_sys::Reflect::set(&record, &key.into(), &get(key)?)?;
    }
    js_sys::Reflect::set(&record, &"role".into(), &or(get("role")?, "base".into()))?;
    js_sys::Reflect::set(
        &record,
        &"refEntryId".into(),
        &or(get("refEntryId")?, JsValue::NULL),
    )?;
    Ok(record.into())
}

type Decision = Closure<dyn FnMut(JsValue, JsValue) -> Result<JsValue, JsValue>>;

impl Tables {
    /// Resolve only the blob indexes selected by the transaction decision.
    fn begin_transaction(
        &self,
        plan: Plan,
        record: impl Fn(usize) -> Result<JsValue, JsValue> + 'static,
    ) -> Result<(Promise, Decision), JsValue> {
        let reads = encode(&plan.reads())?;
        // The host calls this once, synchronously, inside its transaction.
        let decide = Closure::once(
            move |entries: JsValue, hashes: JsValue| -> Result<JsValue, JsValue> {
                let Some(writes) = plan
                    .decide(decode(entries)?, decode(hashes)?)
                    .map_err(invalid)?
                else {
                    return Ok(JsValue::NULL);
                };
                let selected = Array::new();
                for index in &writes.blobs {
                    selected.push(&record(*index)?);
                }
                let value = encode(&writes)?;
                js_sys::Reflect::set(&value, &"blobs".into(), &selected)?;
                Ok(value)
            },
        );
        let promise = self.transact_entries(reads, decide.as_ref().unchecked_ref())?;
        Ok((promise, decide))
    }

    async fn transact_with(
        &self,
        plan: Plan,
        record: impl Fn(usize) -> Result<JsValue, JsValue> + 'static,
    ) -> Result<bool, Failure> {
        let (promise, _decision) = self.begin_transaction(plan, record)?;
        let written = JsFuture::from(promise).await.map_err(Failure)?;
        Ok(written.as_bool().unwrap_or(false))
    }

    pub(crate) async fn query<T: DeserializeOwned>(&self, query: Query) -> Result<T, JsValue> {
        store::query(self, query)
            .await
            .map_err(|Failure(error)| error)
    }
    pub(crate) async fn run(&self, op: Op) -> Result<bool, JsValue> {
        store::run(self, op).await.map_err(|Failure(error)| error)
    }
}

fn invalid(error: sync_runtime::store::Invalid) -> JsValue {
    js_sys::Error::new(&error.0).into()
}

// Keep the database promise chain in the host. Resuming through the Wasm
// executor can let IndexedDB commit an enclosing Dexie transaction early.
// The host owns these single-use callbacks, including when a read rejects.
#[wasm_bindgen(js_name=queryEntries,unchecked_return_type="Promise<unknown>")]
pub fn query_entries(
    tables: Tables,
    #[wasm_bindgen(unchecked_param_type = "import('./store/ports').EntryQueryInput")]
    query: JsValue,
) -> Result<Promise, JsValue> {
    let query: Query = decode(query)?;
    let rows = tables.read_entries(encode(&query.lookups())?)?;
    let answer =
        Closure::once(move |rows: JsValue| encode(&query.answer(decode(rows)?).map_err(invalid)?));
    rows.unchecked_ref::<ReadPromise>()
        .answer(answer.into_js_value().unchecked_into())
}

#[wasm_bindgen(js_name=runEntryOp,unchecked_return_type="Promise<boolean>")]
pub fn run_entry_op(
    tables: Tables,
    #[wasm_bindgen(unchecked_param_type = "import('./store/ports').EntryOp")] op: JsValue,
    #[wasm_bindgen(
        unchecked_param_type = "readonly (import('./store/records').CachedSyncBlobRow | null)[]"
    )]
    blobs: Array,
) -> Result<Promise, JsValue> {
    let (promise, decision) = tables.begin_transaction(Plan::new(decode(op)?), move |index| {
        borrowed_blob_record(&blobs.get(index as u32))
    })?;
    drop(decision.into_js_value());
    Ok(promise)
}

#[wasm_bindgen(js_name=countEntryProgress,unchecked_return_type="import('./store/records').SyncProgressCounts")]
pub fn count_entry_progress(
    #[wasm_bindgen(unchecked_param_type = "import('./store/entry-record').EntryRecord[]")]
    rows: JsValue,
) -> Result<JsValue, JsValue> {
    encode(
        &Query::Progress
            .answer(vec![decode(rows)?])
            .map_err(invalid)?,
    )
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./store/ports').SyncConnectionStore")]
    pub type ConnectionStore;
    #[wasm_bindgen(method, catch, js_name = readSyncConnection)]
    async fn read_connection(this: &ConnectionStore) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readLocalVaultId)]
    async fn read_id(this: &ConnectionStore) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeSyncConnection)]
    async fn write_connection(
        this: &ConnectionStore,
        connection: JsValue,
    ) -> Result<JsValue, JsValue>;
}

impl connection::Store for ConnectionStore {
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    async fn read(&self) -> Result<Option<Connection>, JsValue> {
        decode(self.read_connection().await?)
    }
    async fn local_id(&self) -> Result<String, JsValue> {
        decode(self.read_id().await?)
    }
    async fn write(&self, connection: &Connection) -> Result<(), JsValue> {
        self.write_connection(encode(connection)?).await.map(drop)
    }
}

#[wasm_bindgen(js_name = connectVault, unchecked_return_type="Promise<string>")]
pub fn connect_vault(store: ConnectionStore, remote: js_sys::JsString) -> Promise {
    if !remote.is_valid_utf16() {
        return Promise::reject(&js_sys::Error::new("Invalid Unicode in remote vault ID"));
    }
    // Reserve the binding before yielding to the JS executor.
    let coordinator = crate::coordinator::for_store(&store);
    let binding = connection::connect(&coordinator, store, remote.into());
    wasm_bindgen_futures::future_to_promise(async move { binding.await.map(Into::into) })
}

use crate::operations::SyncRuntime;
#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=readLocalVaultId)]
    pub async fn read_local_vault_id(&self) -> Result<String, JsValue> {
        let store = self
            .store()
            .ok_or_else(|| js_sys::Error::new("Local sync store is not initialized."))?;
        let connection = connection::Store::read(store.unchecked_ref::<ConnectionStore>()).await?;
        Ok(connection.map(|c| c.local_vault_id).unwrap_or_default())
    }

    #[wasm_bindgen(js_name=getEntryIdForPath, unchecked_return_type="string | null")]
    pub async fn entry_id_for_path(&self, path: &js_sys::JsString) -> Result<JsValue, JsValue> {
        let Some(store) = self.store() else {
            return Ok(JsValue::NULL);
        };
        let entry: Option<store::EntryRow> = store
            .unchecked_ref::<Tables>()
            .query(Query::EntryAt(crate::rules::path(path)?))
            .await?;
        Ok(entry
            .map(|e| JsValue::from(e.entry_id))
            .unwrap_or(JsValue::NULL))
    }

    #[wasm_bindgen(js_name=getPathForEntryId, unchecked_return_type="string | null")]
    pub async fn path_for_entry(&self, id: String) -> Result<JsValue, JsValue> {
        let Some(store) = self.store() else {
            return Ok(JsValue::NULL);
        };
        let entry: Option<store::EntryRow> = store
            .unchecked_ref::<Tables>()
            .query(Query::Entry(id))
            .await?;
        Ok(entry
            .and_then(|e| e.path)
            .map(JsValue::from)
            .unwrap_or(JsValue::NULL))
    }

    #[wasm_bindgen(js_name=hasPendingMutations)]
    pub async fn pending(&self) -> Result<bool, JsValue> {
        let Some(store) = self.store() else {
            return Ok(false);
        };
        let rows: Vec<serde::de::IgnoredAny> = store
            .unchecked_ref::<Tables>()
            .query(Query::Pending {
                limit: Some(1),
                exclude: vec![],
            })
            .await?;
        Ok(!rows.is_empty())
    }
}

use crate::operations::Store;
use sync_runtime::pull::Marker;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch, js_name = getCursor)]
    async fn read_cursor(this: &Store) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = setCursor)]
    pub(crate) async fn checkpoint(this: &Store, cursor: f64) -> Result<(), JsValue>;
    #[wasm_bindgen(method, getter, js_name = deferredFiles)]
    pub(crate) fn deferred_files(this: &Store) -> Option<Markers>;
    pub(crate) type Markers;
    #[wasm_bindgen(method, catch)]
    pub(crate) async fn get(this: &Markers, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &Markers) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = getMany)]
    async fn many(this: &Markers, ids: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn put(this: &Markers, files: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remove(this: &Markers, ids: JsValue) -> Result<(), JsValue>;
}

impl Store {
    // Check the stored cursor before it enters a handshake or a sync request.
    pub(crate) async fn cursor(&self) -> Result<u64, JsValue> {
        self.read_cursor()
            .await?
            .as_f64()
            .filter(|n| {
                n.fract() == 0.0 && (0.0..=sync_runtime::MAX_SAFE_INTEGER as f64).contains(n)
            })
            .map(|n| n as u64)
            .ok_or_else(|| js_sys::Error::new("Invalid unsigned integer from the host").into())
    }

    pub(crate) async fn markers(&self) -> Result<Vec<Marker>, JsValue> {
        match self.deferred_files() {
            Some(files) => decode(files.list().await?),
            None => Ok(Vec::new()),
        }
    }

    pub(crate) async fn lookup_markers<T: DeserializeOwned>(
        &self,
        ids: &[String],
    ) -> Result<Vec<Option<T>>, JsValue> {
        match self.deferred_files() {
            Some(files) => decode(
                files
                    .many(ids.iter().map(JsValue::from).collect::<Array>().into())
                    .await?,
            ),
            None => Ok(ids.iter().map(|_| None).collect()),
        }
    }

    pub(crate) async fn save_markers(&self, files: &[Marker]) -> Result<(), JsValue> {
        if let Some(markers) = self.deferred_files() {
            markers.put(encode(files)?).await?;
        }
        Ok(())
    }

    pub(crate) async fn remove_markers(&self, ids: &[String]) -> Result<(), JsValue> {
        if let Some(markers) = self.deferred_files() {
            markers.remove(encode(ids)?).await?;
        }
        Ok(())
    }
}

impl store::RemoteWrites for Tables {
    type Error = JsValue;
    type Bytes = crate::crypto::JsBytes;
    async fn commit_remote(
        &self,
        op: Op,
        blobs: store::RemoteBlobs<Self::Bytes>,
    ) -> Result<bool, JsValue> {
        // Rust already owns the encrypted bytes. Only expose rows selected
        // by the transaction, without copying their Uint8Arrays.
        self.transact_with(Plan::new(op), move |index| {
            let b = blobs
                .get(index)
                .and_then(Option::as_ref)
                .ok_or_else(|| js_sys::Error::new("Missing transaction blob"))?;
            crate::blob::remote_blob(&b.blob_id, &b.hash, &b.entry_id, &b.bytes, b.cached_at)
        })
        .await
        .map_err(|Failure(error)| error)
    }
}
