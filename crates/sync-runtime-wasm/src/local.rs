pub(crate) mod change;

use crate::{
    crypto::SyncCipher,
    memory::{ByteBudget, ContentReservation},
    platform::NativeSource,
};
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    local::{
        Paths, Stat,
        events::{self, Events, Observer},
        read::Reader,
    },
    mutation::*,
    pull::Metadata,
    reconcile::{Entry, FileSource, Listed, Scan},
    store::{Op, Query, Reconcile},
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
    #[wasm_bindgen(extends = crate::platform::Primitives, extends = crate::crypto::KeySource)]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(extends = NativeSource)]
    pub type Listing;
    #[wasm_bindgen(method, catch)]
    async fn files(
        this: &Listing,
        config: bool,
        offset: f64,
        count: f64,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn lookup(this: &Listing, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(extends = NativeSource)]
    pub type EventFile;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
}

pub(crate) struct Io<P = ()> {
    budget: ByteBudget,
    source: P,
    host: Host,
    tables: crate::store::Tables,
    cipher: crate::crypto::OperationCipher,
}

impl Io {
    pub(crate) fn new(host: Host, tables: crate::store::Tables, budget: &ByteBudget) -> Self {
        Self {
            budget: budget.clone(),
            source: (),
            host,
            tables,
            cipher: Default::default(),
        }
    }
    pub(crate) fn with_cipher(
        host: Host,
        tables: crate::store::Tables,
        cipher: SyncCipher,
        budget: &ByteBudget,
    ) -> Self {
        Self {
            budget: budget.clone(),
            source: (),
            host,
            tables,
            cipher: crate::crypto::OperationCipher::ready(cipher),
        }
    }
    pub(crate) fn with_source<T>(self, source: T) -> Io<T> {
        Io {
            budget: self.budget,
            host: self.host,
            tables: self.tables,
            cipher: self.cipher,
            source,
        }
    }
}
impl<P> Io<P> {
    pub(crate) fn cipher(&self) -> Result<SyncCipher, JsValue> {
        self.cipher.get(|| crate::crypto::open_cipher(&self.host))
    }
}

impl<P> Writer for Io<P> {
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

impl<P> Paths for Io<P> {
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        self.host.same(a, b).await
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

impl<P> Events for Io<P> {
    async fn query<T: DeserializeOwned>(&self, query: Query) -> Result<T, JsValue> {
        self.tables.query(query).await
    }
    async fn commit(&self, op: Op) -> Result<(), JsValue> {
        self.tables.run(op).await.map(drop)
    }
}

pub(crate) struct ScanSource {
    pub listing: Listing,
    pub policy: crate::rules::Policy,
}
type Scanner = Io<ScanSource>;
impl Scan for Scanner {
    async fn files(
        &self,
        source: FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<Listed>, JsValue> {
        decode(
            self.source
                .listing
                .files(source == FileSource::Config, offset as f64, count as f64)
                .await?,
        )
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.host.hidden(path).await
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>, JsValue> {
        decode(self.source.listing.lookup(path).await?)
    }
    type Budget = ByteBudget;
    fn budget(&self) -> ByteBudget {
        self.budget.clone()
    }
    async fn hash(&self, budget: &ByteBudget, file: &Listed) -> Result<String, JsValue> {
        self.source
            .listing
            .hash_local(budget, file.handle, &file.path, file.stat.size)
            .await
    }
    async fn excluded_alias(
        &self,
        path: &str,
    ) -> Result<Option<sync_runtime::rules::Exclusion>, JsValue> {
        self.source.policy.alias(path).await.map(Some)
    }
    async fn entries(&self) -> Result<Vec<Entry>, JsValue> {
        self.tables.query(Query::ReconcileStates).await
    }
    type Batch = Vec<Reconcile>;
    fn prepare(&self, updates: &[Update]) -> Result<Vec<Reconcile>, JsValue> {
        updates
            .iter()
            .map(|update| {
                Reconcile::try_from(update).map_err(|_| Error::new("Invalid sync update").into())
            })
            .collect()
    }
    async fn clear_local(&self, id: &str) -> Result<(), JsValue> {
        self.tables.run(Op::ClearLocal(id.into())).await.map(drop)
    }
    async fn apply_batch(&self, batch: Vec<Reconcile>) -> Result<(), JsValue> {
        if batch.is_empty() {
            return Ok(());
        }
        self.tables.run(Op::Reconcile(batch)).await.map(drop)
    }
    fn stale(&self) -> JsValue {
        self.host.stale()
    }
    fn included(&self, path: &str) -> Result<bool, JsValue> {
        Ok(self.source.policy.select(path, false)?.included)
    }
    fn device(&self, path: &str) -> Result<bool, JsValue> {
        self.source.policy.device(path)
    }
    fn fold(&self, path: &str) -> Result<String, JsValue> {
        Ok(crate::rules::fold(path))
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, getter)]
    fn initial(this: &EventFile) -> JsValue;
    #[wasm_bindgen(method, getter, js_name = tracksPath)]
    fn tracks_path(this: &EventFile) -> bool;
    #[wasm_bindgen(method, catch)]
    fn current(this: &EventFile) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashListed)]
    async fn hash_listed(this: &Listing, handle: usize) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashBuffered)]
    async fn hash_buffered(this: &EventFile) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readStream)]
    async fn read_stream(
        this: &EventFile,
        native: &JsValue,
        path: &str,
    ) -> Result<JsValue, JsValue>;
}

pub struct FileRead {
    _reservation: ContentReservation,
    reader: Reader<JsValue>,
    initial: Option<Stat>,
}

fn local_hash(value: JsValue) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new("Expected a local file hash").into())
}

// Single-file callers use the same admission and reader as a full scan.
#[wasm_bindgen(js_name = hashLocalFile)]
pub async fn hash_local_file(
    shared: crate::memory::SharedBudget,
    #[wasm_bindgen(unchecked_param_type = "import('./content/content-runtime').LocalReader")]
    io: Listing,
    path: String,
    size: f64,
) -> Result<String, JsValue> {
    let budget = ByteBudget::open(None, Some(shared))?;
    io.hash_local(&budget, 0, &path, size).await
}

impl Listing {
    async fn hash_local(
        &self,
        budget: &ByteBudget,
        handle: usize,
        path: &str,
        size: f64,
    ) -> Result<String, JsValue> {
        let reader = self.reader(size).await?;
        let _reservation = budget.request(reader.bytes()).await?;
        match reader {
            Reader::Stream(native) => self.stream_hash(&native, path, size).await,
            Reader::Buffered(_) => local_hash(self.hash_listed(handle).await?),
        }
    }
}

impl Observer for Io<EventFile> {
    type FileRead = FileRead;
    async fn reserve(&self) -> Result<FileRead, JsValue> {
        let initial = decode(self.source.initial())?;
        let reader = Reader::for_event(initial, self.source.tracks_path(), async || {
            self.source.open_native().await
        })
        .await?;
        Ok(FileRead {
            _reservation: self.budget.request(reader.bytes()).await?,
            reader,
            initial,
        })
    }
    async fn read_file(&self, read: &FileRead) -> Result<events::Content, JsValue> {
        read.reader
            .event(
                read.initial,
                decode(self.source.current()?)?,
                async || local_hash(self.source.hash_buffered().await?),
                async |native, path| decode(self.source.read_stream(native, path).await?),
            )
            .await
    }
}
