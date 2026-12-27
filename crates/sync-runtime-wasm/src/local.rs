pub(crate) mod change;
pub(crate) mod observed;
pub(crate) mod scan;

use crate::{
    crypto::SyncCipher,
    memory::{ByteBudget, ContentReservation},
    platform::wait_held,
    store::Store,
};
use js_sys::{Error, JSON, Promise};
use serde::{Serialize, de::DeserializeOwned};
use std::cell::Cell;
use sync_content::{Context, Metadata, v3::Id};
use sync_protocol::realtime::{Deployment, DeploymentState, LocalEdits, SyncProtocol};
use sync_resources::memory::{LocalStages, Purpose};
use sync_runtime::{
    execution::mutation::Writer,
    local::{
        Paths,
        events::{self, Events, Observer},
        read,
        reconcile::{FileSource, Listed, Scan},
    },
    transfer::{
        v2::push::payload::upload_fits,
        v3::{snapshot_fits, upload_purpose},
    },
};
use sync_vault_store::{Op, Pending, read::Read};
use wasm_bindgen::prelude::*;

type Stages = LocalStages<crate::crypto::JsBytes, JsValue>;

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
    #[wasm_bindgen(method, catch, js_name=localDeployment)]
    async fn local_deployment(this: &crate::connection::Io) -> Result<JsValue, JsValue>;
    pub type Listing;
    #[wasm_bindgen(method, catch, js_name = fileCount)]
    fn file_count(this: &Listing, config: bool) -> Result<f64, JsValue>;
    #[wasm_bindgen(method, getter, js_name = canSnapshot)]
    pub(crate) fn can_snapshot(this: &Listing) -> bool;
    #[wasm_bindgen(method, js_name=deferHash)]
    fn defer_hash(this: &Listing, error: &JsValue, retrying: bool) -> bool;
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
    fn lookup(this: &Listing, path: &str) -> Result<Promise, JsValue>;
    pub type EventFile;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
}

impl crate::session::Run {
    pub(crate) async fn edit_protocol(&self) -> Result<LocalEdits, JsValue> {
        use sync_runtime::session::RulesHost;
        let edits = SyncProtocol::resolve_local(self.engine.active_protocol(), async || {
            let (hostname, stored): (Option<String>, DeploymentState) =
                decode(self.io.local_deployment().await?)?;
            Ok::<_, JsValue>((Deployment::from_hostname(hostname.as_deref()), stored))
        })
        .await?;
        if let Some(store) = self.engine.store() {
            store
                .edits()
                .configure(&self.current_rules()?.rules.config_dir);
        }
        Ok(edits)
    }
}

pub(crate) struct Io<P = ()> {
    budget: ByteBudget,
    snapshot: Option<SyncProtocol>,
    edits: LocalEdits,
    engine: Option<std::rc::Rc<crate::runtime::Engine>>,
    stages: Stages,
    source: P,
    host: Host,
    tables: Store,
    cipher: crate::crypto::OperationCipher,
    draft_vault: Cell<Option<Id>>,
}

impl Io {
    pub(crate) fn new(host: Host, tables: Store, budget: &ByteBudget) -> Self {
        Self {
            budget: budget.clone(),
            snapshot: None,
            edits: LocalEdits::new(Some(SyncProtocol::V2)),
            engine: None,
            stages: Stages::new(None, js_sys::Date::now),
            source: (),
            host,
            tables,
            cipher: Default::default(),
            draft_vault: Cell::new(None),
        }
    }
    pub(crate) fn with_cipher(
        host: Host,
        tables: Store,
        cipher: SyncCipher,
        budget: &ByteBudget,
    ) -> Self {
        Self {
            cipher: crate::crypto::OperationCipher::ready(cipher),
            ..Self::new(host, tables, budget)
        }
    }
    pub(crate) fn with_source<T>(
        self,
        source: T,
        stages: Stages,
        engine: std::rc::Rc<crate::runtime::Engine>,
    ) -> Io<T> {
        Io {
            snapshot: None,
            edits: LocalEdits::new(None),
            engine: Some(engine),
            stages,
            budget: self.budget,
            host: self.host,
            tables: self.tables,
            cipher: self.cipher,
            draft_vault: self.draft_vault,
            source,
        }
    }
}
impl<P> Io<P> {
    pub(crate) fn set_protocol(&mut self, edits: LocalEdits) {
        self.edits = edits;
        let protocol = edits.protocol;
        // Before first contact, the host must still account for both copies
        // of an Obsidian snapshot. The draft remains v2 compatible.
        self.snapshot = if self.budget.resource_limits().is_some()
            || self
                .host
                .unchecked_ref::<crate::platform::VaultFiles>()
                .uses_snapshot()
        {
            Some(protocol.unwrap_or(SyncProtocol::V3))
        } else {
            protocol.filter(|p| *p == SyncProtocol::V3)
        };
    }

    fn can_snapshot(&self, purpose: Purpose, size: f64) -> bool {
        let Some(protocol) = self.snapshot else {
            return true;
        };
        if !(0.0..=u32::MAX as f64).contains(&size) || size.fract() != 0. {
            return false;
        }
        match protocol {
            SyncProtocol::V3 => snapshot_fits(&self.budget, purpose, size as u64),
            // V2 needs one complete envelope within the adapter range.
            SyncProtocol::V2 => upload_fits(&self.budget, size),
        }
    }

    async fn reserve_hash(
        &self,
        budget: &ByteBudget,
        purpose: Purpose,
        size: f64,
    ) -> Result<ContentReservation, JsValue> {
        if self.snapshot.is_some() {
            // Charge the snapshot and the bridge copy before calling the host.
            budget
                .request_whole_file(2 * byte_count(size)?, purpose)
                .await
        } else {
            budget.request(size).await
        }
    }

    pub(crate) fn cipher(&self) -> Result<SyncCipher, JsValue> {
        self.cipher.get(|| crate::crypto::open_cipher(&self.host))
    }

    // A store is bound to one remote vault. Resolve it lazily for the
    // first v3 draft and keep only its ID for this operation's lifetime.
    async fn draft_vault(&self) -> Result<Id, JsValue> {
        if let Some(id) = self.draft_vault.get() {
            return Ok(id);
        }
        let id = sync_vault_store::connection::Store::read(&self.tables)
            .await?
            .ok_or_else(|| Self::invalid("Missing vault attachment"))?
            .remote_vault_id
            .parse()
            .map_err(Self::invalid)?;
        self.draft_vault.set(Some(id));
        Ok(id)
    }
}

impl<P> Writer for Io<P> {
    fn local_protocol(&self) -> Option<SyncProtocol> {
        self.edits.protocol
    }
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
        let vault = self.draft_vault().await?;
        self.stages
            .metadata(async {
                self.cipher()?
                    .inner()
                    .v3(vault, sync_runtime::VAULT_KEY_VERSION)
                    .seal_revision(revision, metadata)
                    .await
                    .map_err(crate::crypto_host::error)
            })
            .await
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
        self.stages
            .metadata(self.cipher()?.seal(&metadata, &context))
            .await
    }
}

impl<P> Paths for Io<P> {
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        self.stages.disk(async |_| self.host.same(a, b).await).await
    }
    async fn decrypt(&self, pending: &Pending) -> Result<String, JsValue> {
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        self.stages
            .metadata(async {
                Ok(self
                    .cipher()?
                    .open(&pending.encrypted_metadata, &context)
                    .await?
                    .path)
            })
            .await
    }
}

impl<P> Events for Io<P> {
    fn unresolved(pending: events::Unresolved) -> JsValue {
        // Watchers can distinguish a deferred edit from a failed file read
        // without interpreting the diagnostic or a server's error code.
        let error = Self::invalid(pending.message());
        let kind = match pending {
            events::Unresolved::Revision => "revision",
            events::Unresolved::Deletion => "deletion",
        };
        let _ = js_sys::Reflect::set(&error, &"unresolvedEdit".into(), &kind.into());
        error
    }

    fn protect_legacy(&self) -> bool {
        match &self.engine {
            Some(engine) => self.edits.protect_legacy(engine.active_protocol()),
            None => self.edits.protocol != Some(SyncProtocol::V2),
        }
    }
    async fn upload_vault(&self) -> Result<Option<Id>, JsValue> {
        self.draft_vault().await.map(Some)
    }
    async fn local_at(&self, path: &str) -> Result<Option<sync_vault_store::Row>, JsValue> {
        self.tables.local_at(path).await
    }
    async fn query<Q: Read>(&self, query: Q) -> Result<Q::Output, JsValue> {
        self.tables.query(query).await
    }
    async fn commit(&self, op: Op) -> Result<(), JsValue> {
        self.stages.check()?;
        self.tables
            .run(op)
            .await?
            .then_some(())
            .ok_or_else(|| self.host.stale())
    }
}

pub(crate) struct ScanSource {
    pub(crate) run: crate::session::Run,
    pub(crate) listing: Listing,
    pub(crate) can_snapshot: bool,
    pub(crate) retrying: bool,
    pub(crate) index: std::rc::Rc<crate::store::IndexCache>,
    pub(crate) poll: Cell<Option<crate::local::scan::PollSnapshot>>,
}

type Scanner = Io<ScanSource>;
impl Scan for Scanner {
    fn remember_listing(&self) {
        self.source
            .index
            .poll
            .replace(self.source.poll.take().filter(|p| !p.watch.changed()));
    }

    fn hash_concurrency(&self, requested: usize) -> usize {
        self.stages.scan_width(requested)
    }

    type Error = JsValue;
    type Local = Self;
    fn metadata_concurrency(&self) -> usize {
        #[cfg(feature = "test-support")]
        if let Some(width) = self.tables.scan_metadata_concurrency() {
            return width as usize;
        }
        8
    }
    #[cfg(feature = "test-support")]
    fn phase(&self, name: &str) -> Result<(), JsValue> {
        if let Some(mark) = self.tables.reconcile_phase()? {
            mark.call1(&self.tables, &name.into())?;
        }
        Ok(())
    }
    async fn yield_if_needed(&self) -> Result<(), JsValue> {
        self.source.listing.yield_if_needed().await
    }
    async fn entries(&self) -> Result<sync_runtime::local::reconcile::Entries, JsValue> {
        self.source.index.load(&self.tables, &self.budget).await
    }
    fn file_count(&self, source: FileSource) -> Result<usize, JsValue> {
        let count = self
            .source
            .listing
            .file_count(source == FileSource::Config)?;
        usize::try_from(byte_count(count)?).map_err(|_| Self::invalid("Invalid listing length"))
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
                .listing
                .files(source == FileSource::Config, offset as f64, count as f64)
                .await?,
        )
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.stages
            .disk(async |_| self.host.hidden(path).await)
            .await
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>, JsValue> {
        self.stages
            .disk(async |hold| decode(wait_held(self.source.listing.lookup(path), hold).await?))
            .await
    }
    type Budget = ByteBudget;
    fn budget(&self) -> ByteBudget {
        self.budget.clone()
    }
    fn defer_hash(&self, error: &JsValue) -> bool {
        let defer = self.source.listing.defer_hash(error, self.source.retrying);
        if defer {
            self.source.run.defer_snapshot(error);
        }
        defer
    }
    fn recheck_snapshot(&self, path: &str) -> bool {
        self.source.run.engine.recheck_snapshot(path)
    }
    fn can_hash(&self, file: &Listed) -> bool {
        let allowed = (self.snapshot.is_none() || self.source.can_snapshot)
            && self.can_snapshot(upload_purpose(&file.path), file.stat.size);
        if !allowed {
            self.source.poll.take();
        }
        allowed
    }
    async fn hash(&self, budget: &ByteBudget, file: &Listed) -> Result<String, JsValue> {
        let size = file.stat.size;
        if budget.resource_limits().is_some() {
            return self
                .stages
                .hash(
                    upload_purpose(&file.path),
                    2 * byte_count(size)?,
                    async |hold| {
                        let timing = budget.measure_scan().then(|| {
                            let times = js_sys::Float64Array::new_with_length(2);
                            // A host without timing support leaves the sample invalid.
                            times.set_index(0, f64::NAN);
                            times.set_index(1, f64::NAN);
                            (js_sys::Date::now(), times)
                        });
                        let capture = self.capture(&self.source.index.uploads, &file.path, size);
                        let task = self.source.listing.hash_listed(
                            file.handle,
                            Some(size),
                            timing.as_ref().map(|(_, times)| times),
                            capture.as_ref().map(|c| &c.output),
                        );
                        let hash = local_hash(wait_held(task, hold).await?)?;
                        self.stages.check()?;
                        if let Some(capture) = capture {
                            capture.save(budget, &hash, file.stat);
                        }
                        if let Some((started, times)) = timing {
                            budget.scan_completed(
                                started,
                                js_sys::Date::now(),
                                size as u64,
                                times.get_index(0),
                                times.get_index(1),
                            );
                        }
                        Ok(hash)
                    },
                )
                .await;
        }
        read::hash_listed(
            size,
            async |bytes| {
                self.reserve_hash(budget, upload_purpose(&file.path), bytes)
                    .await
            },
            async |grant| {
                let hold = grant.hold(byte_count(size)?)?;
                let task = self.source.listing.hash_listed(
                    file.handle,
                    self.snapshot.map(|_| size),
                    None,
                    None,
                );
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
    #[wasm_bindgen(method, getter)]
    fn deferred(this: &EventFile) -> JsValue;
    #[wasm_bindgen(method, getter, js_name = initialSize)]
    fn initial_size(this: &EventFile) -> f64;
    #[wasm_bindgen(method, catch, js_name = hashListed)]
    fn hash_listed(
        this: &Listing,
        handle: usize,
        limit: Option<f64>,
        times: Option<&js_sys::Float64Array>,
        capture: Option<&js_sys::Object>,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashCurrent)]
    fn hash_current(
        this: &EventFile,
        reserved: f64,
        snapshot: bool,
        capture: Option<&js_sys::Object>,
    ) -> Result<Promise, JsValue>;
}

fn local_hash(value: JsValue) -> Result<String, JsValue> {
    value
        .as_string()
        .ok_or_else(|| Error::new("Expected a local file hash").into())
}

pub(crate) fn byte_count(size: f64) -> Result<u64, JsValue> {
    if !(0.0..=sync_platform::MAX_SAFE_INTEGER as f64).contains(&size) || size.fract() != 0. {
        return Err(Error::new("Expected a safe integer file size").into());
    }
    Ok(size as u64)
}

#[cfg(feature = "test-support")]
#[wasm_bindgen(js_name = hashLocalFile)]
pub async fn hash_local_file(
    shared: &crate::memory::SharedBudget,
    #[wasm_bindgen(unchecked_param_type = "import('../content/runtime').LocalReader")] io: Listing,
    size: f64,
) -> Result<String, JsValue> {
    let budget = shared.budget();
    budget.check()?;
    let bytes = byte_count(size)?;
    let grant = budget.request_hash(bytes).await?;
    let hold = grant.hold(bytes)?;
    local_hash(wait_held(io.hash_listed(0, Some(size), None, None), hold).await?)
}

pub(super) struct EventSource {
    index: std::rc::Rc<crate::store::IndexCache>,
    path: String,
    run: crate::session::Run,
    file: Option<EventFile>,
    initial_size: f64,
    purpose: Purpose,
}

impl Observer for Io<EventSource> {
    type Reservation = (f64, ContentReservation);
    fn scan_pending(&self) -> bool {
        self.source.run.engine.scan_pending()
    }
    async fn prepare_local(&mut self) -> Result<(), JsValue> {
        self.set_protocol(self.source.run.edit_protocol().await?);
        Ok(())
    }
    fn can_read(&self, minimum: f64) -> bool {
        self.can_snapshot(self.source.purpose, self.source.initial_size)
            && self.can_snapshot(self.source.purpose, minimum)
    }
    async fn reserve_delete(&self) -> Result<Option<Self::Reservation>, JsValue> {
        Ok(self.stages.reserve_delete().await?.map(|grant| (0., grant)))
    }
    async fn reserve(&self, minimum: f64) -> Result<Self::Reservation, JsValue> {
        let size = self.source.initial_size.max(minimum);
        let grant = self
            .stages
            .guard(self.reserve_hash(&self.budget, self.source.purpose, size))
            .await?;
        self.stages.bind_event(&grant)?;
        Ok((size, grant))
    }
    async fn read_file(
        &self,
        reservation: &Self::Reservation,
    ) -> Result<events::FileRead, JsValue> {
        let bytes = byte_count(reservation.0)?;
        let hold = reservation.1.hold(if self.snapshot.is_some() {
            2 * bytes
        } else {
            bytes
        })?;
        self.stages
            .event(self.source.purpose, async {
                let file = self
                    .source
                    .file
                    .as_ref()
                    .ok_or_else(|| Self::invalid("Missing local file reader."))?;
                let capture =
                    self.capture(&self.source.index.uploads, &self.source.path, reservation.0);
                let value = wait_held(
                    file.hash_current(
                        reservation.0,
                        self.snapshot.is_some(),
                        capture.as_ref().map(|c| &c.output),
                    ),
                    hold,
                )
                .await?;
                if value.is_null() {
                    self.source.run.defer_snapshot(&file.deferred());
                }
                let result = decode(value)?;
                if let (Some(capture), events::FileRead::Ready(content)) = (capture, &result)
                    && let Some(stat) = content.stat
                {
                    capture.save(&self.budget, &content.hash, stat);
                }
                Ok(result)
            })
            .await
    }
}
