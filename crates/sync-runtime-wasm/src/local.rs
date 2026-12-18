pub(crate) mod change;

use crate::platform::wait_held;
use crate::{
    crypto::SyncCipher,
    memory::{ByteBudget, ContentReservation},
};
use js_sys::{Error, JSON, Promise};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::{
    application::blocks::{snapshot_fits, upload_purpose},
    local::{
        Paths,
        events::{self, Events, Observer},
        read,
    },
    memory::Purpose,
    mutation::Metadata,
    mutation::*,
    reconcile::{FileSource, Listed, Scan},
    store::{Op, read::Read},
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
    #[wasm_bindgen(extends = crate::platform::Primitives, extends = crate::crypto::KeySource, extends = crate::blob::BlobFetch)]
    #[derive(Clone)]
    pub type Host;
    pub type Listing;
    #[wasm_bindgen(method, getter, js_name = canSnapshot)]
    fn can_snapshot(this: &Listing) -> bool;
    #[wasm_bindgen(method, catch, js_name=yieldIfNeeded)]
    async fn yield_if_needed(this: &Listing) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn files(
        this: &Listing,
        config: bool,
        offset: f64,
        count: f64,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn lookup(this: &Listing, path: &str) -> Result<JsValue, JsValue>;
    pub type EventFile;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
}

pub(crate) struct Io<P = ()> {
    budget: ByteBudget,
    v3: bool,
    source: P,
    host: Host,
    tables: crate::store::Tables,
    cipher: crate::crypto::OperationCipher,
}

impl Io {
    pub(crate) fn new(host: Host, tables: crate::store::Tables, budget: &ByteBudget) -> Self {
        Self {
            budget: budget.clone(),
            v3: false,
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
            v3: false,
            source: (),
            host,
            tables,
            cipher: crate::crypto::OperationCipher::ready(cipher),
        }
    }
    pub(crate) fn with_source<T>(
        self,
        source: T,
        protocol: Option<sync_runtime::realtime::SyncProtocol>,
    ) -> Io<T> {
        Io {
            v3: protocol == Some(sync_runtime::realtime::SyncProtocol::V3),
            budget: self.budget,
            host: self.host,
            tables: self.tables,
            cipher: self.cipher,
            source,
        }
    }
}
impl<P> Io<P> {
    fn can_snapshot(&self, purpose: Purpose, size: f64) -> bool {
        !self.v3
            || (size >= 0.
                && size.fract() == 0.
                && snapshot_fits(&self.budget, purpose, size as u64))
    }

    async fn reserve_hash(
        &self,
        budget: &ByteBudget,
        purpose: Purpose,
        size: f64,
    ) -> Result<ContentReservation, JsValue> {
        if self.v3 {
            // Charge the snapshot and the bridge copy before calling the host.
            budget.request_for(2 * byte_count(size)?, purpose).await
        } else {
            budget.request(size).await
        }
    }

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
    async fn seal_draft(
        &self,
        revision: sync_content::v3::Revision,
        metadata: &sync_content::v3::Metadata,
    ) -> Result<String, JsValue> {
        let blobs: &crate::blob::BlobFetch = self.host.as_ref();
        let vault = blobs
            .vault_id("upload")
            .await?
            .parse()
            .map_err(Self::invalid)?;
        self.cipher()?
            .inner()
            .v3(vault, sync_content::v3::KeyVersion::MIN)
            .seal_revision(revision, metadata)
            .await
            .map_err(crate::crypto_host::error)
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
    async fn local_at(&self, path: &str) -> Result<Option<sync_runtime::mutation::Row>, JsValue> {
        self.tables.local_at(path).await
    }
    async fn query<Q: Read>(&self, query: Q) -> Result<Q::Output, JsValue> {
        self.tables.query(query).await
    }
    async fn commit(&self, op: Op) -> Result<(), JsValue> {
        self.tables.run(op).await.map(drop)
    }
}

type Scanner = Io<Listing>;
impl Scan for Scanner {
    type Error = JsValue;
    type Local = Self;
    async fn yield_if_needed(&self) -> Result<(), JsValue> {
        self.source.yield_if_needed().await
    }
    async fn entries(&self) -> Result<Vec<sync_runtime::reconcile::Entry>, JsValue> {
        use sync_runtime::store::{ScanFields, Tables};
        Ok(self
            .tables
            .scan(ScanFields::Reconcile, |row| {
                Some(row.reconcile_state().into())
            })
            .await?)
    }
    fn local(&self) -> &Self {
        self
    }
    async fn files(
        &self,
        source: FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<Listed>, JsValue> {
        decode(
            self.source
                .files(source == FileSource::Config, offset as f64, count as f64)
                .await?,
        )
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.host.hidden(path).await
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>, JsValue> {
        decode(self.source.lookup(path).await?)
    }
    type Budget = ByteBudget;
    fn budget(&self) -> ByteBudget {
        self.budget.clone()
    }
    fn can_hash(&self, file: &Listed) -> bool {
        (!self.v3 || self.source.can_snapshot())
            && self.can_snapshot(upload_purpose(&file.path), file.stat.size)
    }
    async fn hash(&self, budget: &ByteBudget, file: &Listed) -> Result<String, JsValue> {
        let size = file.stat.size;
        read::hash_listed(
            size,
            async |bytes| {
                self.reserve_hash(budget, upload_purpose(&file.path), bytes)
                    .await
            },
            async |grant| {
                let hold = grant.hold(byte_count(size)?)?;
                let task = self
                    .source
                    .hash_listed(file.handle, self.v3.then_some(size));
                local_hash(wait_held(task, hold).await?)
            },
        )
        .await
    }
    fn stale(&self) -> JsValue {
        self.host.stale()
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(method, getter, js_name = initialSize)]
    fn initial_size(this: &EventFile) -> f64;
    #[wasm_bindgen(method, catch, js_name = hashListed)]
    fn hash_listed(this: &Listing, handle: usize, limit: Option<f64>) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashCurrent)]
    fn hash_current(this: &EventFile, reserved: f64, snapshot: bool) -> Result<Promise, JsValue>;
}

fn local_hash(value: JsValue) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new("Expected a local file hash").into())
}

fn byte_count(size: f64) -> Result<u64, JsValue> {
    if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&size) || size.fract() != 0. {
        return Err(Error::new("Expected a safe integer file size").into());
    }
    Ok(size as u64)
}

#[wasm_bindgen(js_name = hashLocalFile)]
pub async fn hash_local_file(
    shared: &crate::memory::SharedBudget,
    #[wasm_bindgen(unchecked_param_type = "import('../content/runtime').LocalReader")] io: Listing,
    size: f64,
) -> Result<String, JsValue> {
    let budget = shared.budget();
    budget.check()?;
    let bytes = byte_count(size)?;
    let grant = budget.request_bounded(bytes).await?;
    let hold = grant.hold(bytes)?;
    local_hash(wait_held(io.hash_listed(0, Some(size)), hold).await?)
}

pub(super) struct EventSource {
    file: EventFile,
    purpose: Purpose,
}

impl Observer for Io<EventSource> {
    type Reservation = (f64, ContentReservation);
    fn can_read(&self, minimum: f64) -> bool {
        self.can_snapshot(self.source.purpose, self.source.file.initial_size())
            && self.can_snapshot(self.source.purpose, minimum)
    }
    async fn reserve(&self, minimum: f64) -> Result<Self::Reservation, JsValue> {
        let size = self.source.file.initial_size().max(minimum);
        Ok((
            size,
            self.reserve_hash(&self.budget, self.source.purpose, size)
                .await?,
        ))
    }
    async fn read_file(
        &self,
        reservation: &Self::Reservation,
    ) -> Result<events::FileRead, JsValue> {
        let hold = reservation.1.hold(byte_count(reservation.0)?)?;
        decode(wait_held(self.source.file.hash_current(reservation.0, self.v3), hold).await?)
    }
}
