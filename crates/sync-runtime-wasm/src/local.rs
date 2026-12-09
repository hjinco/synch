pub(crate) mod change;

use crate::{
    crypto::SyncCipher,
    memory::{ByteBudget, ContentReservation},
    platform::NativeSource,
};
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    Operation,
    local::{
        Paths,
        events::{self, Events, Observer},
    },
    mutation::*,
    pull::Metadata,
    reconcile::{Entry, Listed, Scan},
    store::{EntryRow, Op, Query, Reconcile},
};
use wasm_bindgen::prelude::*;

pub(crate) fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid sync update"))?)
}
pub(crate) fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|e| {
        Error::new(&format!(
            "Invalid {} at column {}",
            std::any::type_name::<T>(),
            e.column()
        ))
        .into()
    })
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = NativeSource, extends = crate::crypto::KeySource)]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn uuid(this: &Host) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    fn now(this: &Host) -> f64;
    #[wasm_bindgen(method, catch)]
    fn included(this: &Host, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn device(this: &Host, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch, js_name = excludedAlias)]
    fn alias(this: &Host, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn fold(this: &Host, path: &str) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn same(this: &Host, a: &str, b: &str) -> Result<JsValue, JsValue>;
}

pub(crate) struct Io {
    host: Host,
    tables: crate::store::Tables,
    cipher: crate::crypto::OperationCipher,
}

impl Io {
    pub(crate) fn new(host: Host, tables: crate::store::Tables) -> Self {
        Self {
            host,
            tables,
            cipher: Default::default(),
        }
    }
    pub(crate) fn with_cipher(
        host: Host,
        tables: crate::store::Tables,
        cipher: SyncCipher,
    ) -> Self {
        Self {
            host,
            tables,
            cipher: crate::crypto::OperationCipher::ready(cipher),
        }
    }
    fn host(&self) -> &Host {
        &self.host
    }
    pub(crate) fn cipher(&self) -> Result<SyncCipher, JsValue> {
        self.cipher.get(|| crate::crypto::open_cipher(&self.host))
    }
}

impl Writer for Io {
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn uuid(&self) -> Result<String, JsValue> {
        self.host.uuid()
    }
    fn now(&self) -> f64 {
        self.host.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, JsValue> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(Into::into),
        };
        self.cipher()?.seal(&metadata, &context).await
    }
}

impl Paths for Io {
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        decode(self.host.same(a, b).await?)
    }
    async fn decrypt(&self, pending: &Pending) -> Result<String, JsValue> {
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        Ok(self
            .cipher()?
            .open(&pending.encrypted_metadata, &context)
            .await?
            .path)
    }
}

/// Entry rows come from the host store through Rust store queries.
impl Events for Io {
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.tables.query(Query::LocalAt(path.into())).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables.query(Query::Local(id.into())).await
    }
    async fn visible(&self, path: &str) -> Result<Option<String>, JsValue> {
        let entry: Option<EntryRow> = self.tables.query(Query::EntryAt(path.into())).await?;
        Ok(entry.map(|entry| entry.entry_id))
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.tables.query(Query::Remote(id.into())).await
    }
    async fn identify(&self, path: &str) -> Result<String, JsValue> {
        match Events::visible(self, path).await? {
            Some(id) => Ok(id),
            None => Writer::uuid(self),
        }
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.tables.query(Query::Dirty(id.into())).await
    }
    async fn deletes(&self) -> Result<Vec<Pending>, JsValue> {
        let pending: Vec<Pending> = self
            .tables
            .query(Query::Pending {
                limit: None,
                exclude: Vec::new(),
            })
            .await?;
        Ok(pending
            .into_iter()
            .filter(|p| p.op == Operation::Delete)
            .collect())
    }
    async fn forget(&self, id: &str) -> Result<(), JsValue> {
        self.tables.run(Op::Delete(id.into())).await.map(drop)
    }
    async fn refresh(&self, row: Row) -> Result<(), JsValue> {
        self.tables.run(Op::ApplyLocal(row)).await.map(drop)
    }
    async fn apply(&self, update: Update) -> Result<(), JsValue> {
        self.tables
            .run(Op::Reconcile(vec![reconcile(&update)?]))
            .await
            .map(drop)
    }
}

/// The runtime's update as the store reads it.
fn reconcile(update: &Update) -> Result<Reconcile, JsValue> {
    serde_json::to_value(update)
        .and_then(serde_json::from_value)
        .map_err(|_| Error::new("Invalid sync update").into())
}

host_methods!(Host, Io::host, Scan {
    files(offset: usize, count: usize) -> Vec<Listed>;
    hidden(path: &str) -> bool;
    lookup(path: &str) -> Option<Listed>;
}
    type Budget = ByteBudget;
    fn budget(&self) -> ByteBudget { self.host.memory() }
    async fn hash(&self, budget: &ByteBudget, file: &Listed) -> Result<String, JsValue> {
        self.host.hash_local(budget, file.handle, &file.path, file.stat.size).await
    }
    async fn excluded_alias(&self, path: &str) -> Result<Option<sync_runtime::rules::Exclusion>, JsValue> {
        let value = self.host.alias(path)?;
        if value.is_undefined() {
            return Ok(None);
        }
        crate::rules::exclusion(value).await.map(Some)
    }
    async fn entries(&self) -> Result<Vec<Entry>, JsValue> {
        self.tables.query(Query::ReconcileStates).await
    }
    type Batch = Vec<Reconcile>;
    fn prepare(&self, updates: &[Update]) -> Result<Vec<Reconcile>, JsValue> {
        updates.iter().map(reconcile).collect()
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.tables.run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply_batch(&self, batch: Vec<Reconcile>) -> Result<(), JsValue> {
        if batch.is_empty() { return Ok(()); }
        self.tables.run(Op::Reconcile(batch)).await.map(drop)
    }
    fn stale(&self) -> JsValue { self.host.stale() }
    fn included(&self, path: &str) -> Result<bool, JsValue> { self.host.included(path) }
    fn device(&self, path: &str) -> Result<bool, JsValue> { self.host.device(path) }
    fn fold(&self, path: &str) -> Result<String, JsValue> { self.host.fold(path) }
);

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, catch)]
    fn suppressed(this: &Host, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, getter, js_name = initialSize)]
    fn initial_size(this: &Host) -> f64;
    #[wasm_bindgen(method, catch, js_name = hashListed)]
    async fn hash_listed(this: &Host, handle: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readFile)]
    async fn event_file(this: &Host, native: &JsValue) -> Result<JsValue, JsValue>;
}

/// Keep the chosen reader and its allocation together until the operation ends.
pub struct FileRead {
    _reservation: ContentReservation,
    native: Option<JsValue>,
}

// Single-file callers use the same admission and reader as a full scan.
#[wasm_bindgen(js_name = hashLocalFile)]
pub async fn hash_local_file(
    #[wasm_bindgen(unchecked_param_type = "import('./content/content-runtime').LocalReader")]
    io: Host,
    path: String,
    size: f64,
) -> Result<String, JsValue> {
    io.hash_local(&io.memory(), 0, &path, size).await
}

impl Host {
    async fn hash_local(
        &self,
        budget: &ByteBudget,
        handle: usize,
        path: &str,
        size: f64,
    ) -> Result<String, JsValue> {
        let read = self.admit(budget, size).await?;
        if let Some(native) = &read.native {
            return self.stream_hash(native, path, size).await;
        }
        self.hash_listed(handle)
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Expected a local file hash").into())
    }

    async fn admit(&self, budget: &ByteBudget, size: f64) -> Result<FileRead, JsValue> {
        let native = self.reader(size).await?;
        let bytes = if native.is_some() {
            sync_runtime::memory::FILE_CHUNK_BYTES.into()
        } else {
            size
        };
        Ok(FileRead {
            _reservation: budget.request(bytes).await?,
            native,
        })
    }
}

impl Observer for Io {
    type FileRead = FileRead;
    async fn reserve(&self) -> Result<FileRead, JsValue> {
        self.host
            .admit(&self.host.memory(), self.host.initial_size())
            .await
    }
    async fn read_file(&self, read: &FileRead) -> Result<events::Content, JsValue> {
        decode(
            self.host
                .event_file(read.native.as_ref().unwrap_or(&JsValue::UNDEFINED))
                .await?,
        )
    }
    fn suppressed(&self, path: &str) -> Result<bool, JsValue> {
        self.host.suppressed(path)
    }
}
