//! Store operations decided in Rust. Hosts read records with the lookups a
//! plan names and, for writes, call `decide` synchronously in the same
//! transaction.

use crate::local::{decode, encode};
use js_sys::{Array, Promise};
use serde::de::DeserializeOwned;
use std::{cell::Cell, rc::Rc};
use sync_vault_store::{self as store, Invalid, Lookup, Op, Plan, Query, Record, read};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[cfg(feature = "test-support")]
#[wasm_bindgen(js_name=createEmptyEntryRecord,unchecked_return_type="import('../store/entry-record').EntryRecord")]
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
    #[wasm_bindgen(typescript_type = "import('../store/ports').SyncEntryTables")]
    #[derive(Clone)]
    pub type Tables;
    #[wasm_bindgen(method, catch, js_name = readEntries)]
    fn read_entries(this: &Tables, lookups: JsValue) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = scanEntries)]
    async fn scan_entries(
        this: &Tables,
        fields: JsValue,
        visit: &js_sys::Function,
        paired: bool,
    ) -> Result<(), JsValue>;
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

mod scan;
mod session;
pub(crate) use scan::{IndexCache, ScanCache};
pub(crate) use session::Store;

impl store::Tables for Tables {
    type Error = Failure;
    async fn read(&self, lookups: &[Lookup]) -> Result<Vec<Vec<Record>>, Failure> {
        let promise = self
            .read_entries(encode(lookups).map_err(Failure)?)
            .map_err(Failure)?;
        let rows = decode(JsFuture::from(promise).await.map_err(Failure)?)?;
        Ok(self.edits().read(lookups, rows))
    }
    async fn scan<T: 'static>(
        &self,
        fields: store::ScanFields,
        project: fn(&Record) -> Option<T>,
    ) -> Result<Vec<T>, Failure> {
        if !self.edits().is_empty()
            && matches!(
                fields,
                store::ScanFields::Local | store::ScanFields::Reconcile
            )
        {
            return Ok(self
                .read(&[Lookup::All])
                .await?
                .iter()
                .flatten()
                .filter_map(project)
                .collect());
        }
        self.project_pages(fields, project).await.map_err(Failure)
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
    pub(crate) fn edits(&self) -> store::Edits {
        crate::coordinator::for_store(self).edits()
    }

    /// Resolve only the blob indexes selected by the transaction decision.
    fn begin_transaction(
        &self,
        plan: Plan,
        record: impl Fn(usize) -> Result<JsValue, JsValue> + 'static,
        decided: impl FnOnce(Option<store::Changes>) + 'static,
    ) -> Result<(Promise, Decision), JsValue> {
        let edits = self.edits();
        let reads = encode(&plan.reads())?;
        // The host calls this once, synchronously, inside its transaction.
        let decide = Closure::once(
            move |entries: JsValue, hashes: JsValue| -> Result<JsValue, JsValue> {
                let Some((writes, changes)) = edits
                    .decide(&plan, decode(entries)?, decode(hashes)?)
                    .map_err(invalid)?
                else {
                    decided(None);
                    return Ok(JsValue::NULL);
                };
                let selected: Array = writes.resolve_blobs(&record)?;
                let value = encode(&writes)?;
                js_sys::Reflect::set(&value, &"blobs".into(), &selected)?;
                decided(Some(changes));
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
        let edits = self.edits();
        // No IndexedDB write transaction for ordinary creates and saves.
        // A mixed batch must recheck its inputs inside the real transaction.
        if plan.local_edits() {
            let reads = plan.reads();
            let rows = self.read_entries(encode(&reads.entries)?)?;
            let entries = decode(JsFuture::from(rows).await?)?;
            if let Some((writes, changes)) = edits.decide(&plan, entries, vec![])?
                && writes.is_empty()
            {
                edits.apply(changes);
                return Ok(true);
            }
        }
        // A rejected batch may be retried as individual writes only if the
        // synchronous decision actually rejected it. Never infer a mismatch
        // from a missing or inconsistent response after a possible commit.
        let expected = Rc::new(Cell::new(None));
        let observed = expected.clone();
        let (promise, _decision) =
            self.begin_transaction(plan, record, move |write| observed.set(Some(write)))?;
        let written = JsFuture::from(promise).await.map_err(Failure)?;
        match (written.as_bool(), expected.take()) {
            (Some(true), Some(Some(changes))) => {
                edits.apply(changes);
                Ok(true)
            }
            (Some(false), Some(None)) => Ok(false),
            _ => Err(Failure(
                js_sys::Error::new("Invalid sync transaction result").into(),
            )),
        }
    }

    pub(crate) async fn local_at(
        &self,
        path: &str,
    ) -> Result<Option<sync_vault_store::Row>, JsValue> {
        store::local_at(self, path)
            .await
            .map_err(|Failure(error)| error)
    }
    pub(crate) async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, JsValue> {
        store::query(self, query)
            .await
            .map_err(|Failure(error)| error)
    }
    pub(crate) async fn run(&self, op: Op) -> Result<bool, JsValue> {
        store::run(self, op).await.map_err(|Failure(error)| error)
    }
}

fn invalid(error: sync_vault_store::Invalid) -> JsValue {
    js_sys::Error::new(&error.0).into()
}

// Keep the database promise chain in the host. Resuming through the Wasm
// executor can let IndexedDB commit an enclosing Dexie transaction early.
// The host owns these single-use callbacks, including when a read rejects.
#[wasm_bindgen(js_name=queryEntries,unchecked_return_type="Promise<unknown>")]
pub fn query_entries(
    tables: Tables,
    #[wasm_bindgen(unchecked_param_type = "import('../store/ports').EntryQueryInput")]
    query: JsValue,
) -> Result<Promise, JsValue> {
    let query: Query = decode(query)?;
    let lookups = query.lookups();
    let edits = tables.edits();
    let rows = tables.read_entries(encode(&lookups)?)?;
    let answer = Closure::once(move |rows: JsValue| {
        // Progress counters describe durable entries on both host stores.
        // The activity host adds the live queue delta exactly once.
        let rows = decode(rows)?;
        let rows = if matches!(query, Query::Progress) {
            rows
        } else {
            edits.read(&lookups, rows)
        };
        encode(&query.answer(rows).map_err(invalid)?)
    });
    rows.unchecked_ref::<ReadPromise>()
        .answer(answer.into_js_value().unchecked_into())
}

#[wasm_bindgen(js_name=runEntryOp,unchecked_return_type="Promise<boolean>")]
pub fn run_entry_op(
    tables: Tables,
    #[wasm_bindgen(unchecked_param_type = "import('../store/ports').EntryOp")] op: JsValue,
    #[wasm_bindgen(
        unchecked_param_type = "readonly (import('../store/records').CachedSyncBlobRow | null)[]"
    )]
    blobs: Array,
) -> Result<Promise, JsValue> {
    let edits = tables.edits();
    let staged = Rc::new(Cell::new(None));
    let output = staged.clone();
    let (promise, decision) = tables.begin_transaction(
        Plan::new(decode(op)?),
        move |index| borrowed_blob_record(&blobs.get(index as u32)),
        move |changes| output.set(changes),
    )?;
    drop(decision.into_js_value());
    if edits.is_empty() {
        return Ok(promise);
    }
    let finish = Closure::once(move |written: JsValue| {
        if written.is_truthy()
            && let Some(changes) = staged.take()
        {
            edits.apply(changes);
        }
        written
    });
    promise
        .unchecked_ref::<ReadPromise>()
        .answer(finish.into_js_value().unchecked_into())
}

#[wasm_bindgen(js_name=countEntryProgress,unchecked_return_type="import('../store/records').SyncProgressCounts")]
pub fn count_entry_progress(
    #[wasm_bindgen(unchecked_param_type = "import('../store/entry-record').EntryRecord[]")]
    rows: JsValue,
) -> Result<JsValue, JsValue> {
    encode(
        &Query::Progress
            .answer(vec![decode(rows)?])
            .map_err(invalid)?,
    )
}

use sync_runtime::execution::selection::Marker;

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
    async fn put(this: &Markers, files: JsValue, preserve_source: bool) -> Result<(), JsValue>;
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
                n.fract() == 0.0 && (0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(n)
            })
            .map(|n| n as u64)
            .ok_or_else(|| js_sys::Error::new("Invalid unsigned integer from the host").into())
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
}
impl sync_runtime::execution::selection::PullStore for Store {
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, JsValue> {
        self.lookup_markers(ids).await
    }
    async fn markers(&self) -> Result<Vec<Marker>, JsValue> {
        match self.deferred_files() {
            Some(files) => decode(files.list().await?),
            None => Ok(Vec::new()),
        }
    }

    async fn save(&self, files: &[Marker]) -> Result<(), JsValue> {
        if let Some(markers) = self.deferred_files() {
            markers.put(encode(files)?, false).await?;
        }
        Ok(())
    }

    async fn save_selection(&self, files: &[Marker]) -> Result<(), JsValue> {
        if let Some(markers) = self.deferred_files() {
            markers.put(encode(files)?, true).await?;
        }
        Ok(())
    }

    async fn remove(&self, ids: &[String]) -> Result<(), JsValue> {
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
            let b = store::remote_blob(&blobs, index).map_err(invalid)?;
            crate::blob::remote_blob(&b.blob_id, &b.hash, &b.entry_id, &b.bytes, b.cached_at)
        })
        .await
        .map_err(|Failure(error)| error)
    }
}
