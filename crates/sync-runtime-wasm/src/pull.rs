use sync_runtime::realtime::Request as SocketRequest;
mod content;
mod execute;

use crate::operations::Store as SyncStore;
use std::cell::OnceCell;

use crate::connection::Socket;
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::coordinator::Coordinator;
use sync_runtime::pull::*;
use sync_runtime::store::Query;
use wasm_bindgen::prelude::*;

fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid pull write"))?)
}
/// JSON would turn a non-finite size into an absent size hint.
fn check_sizes(page: &JsValue) -> Result<(), JsValue> {
    let entries = js_sys::Reflect::get(page, &"entries".into())?;
    if !js_sys::Array::is_array(&entries) {
        return Ok(());
    }
    for entry in js_sys::Array::from(&entries)
        .iter()
        .filter(JsValue::is_object)
    {
        let size = js_sys::Reflect::get(&entry, &"blobSize".into())?;
        if size.as_f64().is_some_and(|size| !size.is_finite()) {
            let id = js_sys::Reflect::get(&entry, &"entryId".into())?;
            let id = id.as_string().unwrap_or_default();
            return Err(Error::new(&format!("Entry state {id} has an invalid blob size.")).into());
        }
    }
    Ok(())
}
fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|_| Error::new("Invalid pull data").into())
}

// The adapter owns reservations, keys and payloads. Only the scoped
// text merge callback reads file bytes. Preserve original JS exceptions.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = crate::platform::Primitives,
        extends = crate::crypto::KeySource,
        extends = execute::Host,
        extends = content::ContentHost,
        extends = crate::recovery::RecoveryHost,
        extends = crate::local::Host,
        extends = crate::blob::BlobFetch
    )]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method, getter, js_name=windowSize)]
    fn window(this: &Host) -> Option<f64>;
    #[wasm_bindgen(method)]
    fn behind(this: &Host) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Host, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn rollback(this: &Host, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=changedPaths)]
    fn changed_paths(this: &Host, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn retry(this: &Host, error: &JsValue) -> bool;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn policy(this: &Host) -> Result<String, JsValue>;

}

// Reconnect checks selection without opening a pull or acquiring a cipher.
pub(crate) struct Selection<T = ()> {
    store: SyncStore,
    policy: crate::rules::Policy,
    selection: SelectionCheck<(u64, u32)>,
    session: T,
}

pub(crate) struct Session {
    host: Host,
    vault: OnceCell<String>,
    cipher: crate::crypto::OperationCipher,
    content: OnceCell<content::Content>,
    socket: Socket,
    activity: u64,
}

pub(crate) type Io = Selection<Session>;

impl Io {
    fn cipher(&self) -> Result<crate::crypto::SyncCipher, JsValue> {
        self.session
            .cipher
            .get(|| crate::crypto::open_cipher(&self.session.host))
    }

    fn payloads(&self) -> Result<&content::Content, JsValue> {
        let cipher = self.cipher()?;
        let vault = self
            .session
            .vault
            .get()
            .ok_or_else(|| Error::new("Pull is not authorized."))?;
        Ok(self.session.content.get_or_init(|| {
            content::open(
                self.session.host.clone().into(),
                cipher,
                self.store.clone(),
                vault.clone(),
                self.policy.clone(),
            )
        }))
    }
}

impl crate::scheduler::Run {
    pub(crate) fn open_pull(
        &self,
        store: SyncStore,
        socket: &Socket,
        activity: u64,
    ) -> (Io, Options) {
        let host = Host::from(self.vault.clone());
        let mut options = Options::new(
            host.atomic_writes(),
            host.check_hidden(),
            host.concurrency(),
            host.window(),
        );
        options.selection = store.deferred_files().is_some();
        let policy = crate::rules::Policy::new(self, options.selection);
        let session = Session {
            host,
            vault: OnceCell::new(),
            cipher: Default::default(),
            content: OnceCell::new(),
            socket: socket.clone(),
            activity,
        };
        let io = Selection::new(policy, store, session);
        (io, options)
    }
}

impl<T> Selection<T> {
    pub(crate) fn new(policy: crate::rules::Policy, store: SyncStore, session: T) -> Self {
        let selection = policy.selection();
        Self {
            store,
            policy,
            selection,
            session,
        }
    }
}

impl<T> SelectionStore for Selection<T> {
    type Error = JsValue;
    async fn markers(&self) -> Result<Vec<Marker>, JsValue> {
        self.store.markers().await
    }
    fn needs_scan(&self) -> bool {
        self.selection.needs_scan()
    }
    async fn excluded(&self, path: &str) -> Result<bool, JsValue> {
        let decision = self.policy.excluded(path).await?;
        Ok(self.selection.excluded(decision))
    }
    fn remember(&self, pending: bool) {
        self.selection.remember(pending)
    }
}

impl Store for Io {
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.store.checkpoint(cursor as f64).await
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, JsValue> {
        self.store.lookup_markers(ids).await
    }
    async fn save_markers(&self, files: &[Marker]) -> Result<(), JsValue> {
        self.store.save_markers(files).await
    }
    async fn remove_markers(&self, ids: &[String]) -> Result<(), JsValue> {
        self.store.remove_markers(ids).await
    }
    async fn entry(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Entry(id.into())).await
    }
    async fn owner(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::EntryAt(path.into())).await
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Remote(id.into())).await
    }
    async fn remotes(&self) -> Result<Vec<Row>, JsValue> {
        self.store.query(Query::Remotes).await
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Local(id.into())).await
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::LocalAt(path.into())).await
    }
    async fn stored(&self, id: &str) -> Result<Option<StoredEntry>, JsValue> {
        self.store.query(Query::State(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<Option<Pending>, JsValue> {
        self.store.query(Query::Dirty(id.into())).await
    }
    async fn mutations(&self) -> Result<Vec<Pending>, JsValue> {
        self.store
            .query(Query::Pending {
                limit: None,
                exclude: Vec::new(),
            })
            .await
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        self.store.cursor().await
    }
    async fn recover(&self, state: &sync_runtime::coordinator::Coordinator) -> Result<(), JsValue> {
        self.policy.check("pull")?;
        self.policy
            .host
            .replay_writes(
                &self.policy,
                self.session.host.clone().into(),
                &self.store,
                state,
            )
            .await
    }
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}

impl Listing for Io {
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.session.host.hidden(path).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        self.session.host.same(a, b).await
    }
    async fn authorize(&self) -> Result<(), JsValue> {
        let blobs: &crate::blob::BlobFetch = self.session.host.as_ref();
        let vault = self
            .policy
            .checked("pull", async || blobs.vault_id("download").await)
            .await?;
        self.session
            .vault
            .set(vault)
            .map_err(|_| Error::new("Pull already authorized").into())
    }
    async fn progress(&self, progress: &Progress) -> Result<(), JsValue> {
        self.policy.host.progress(self.session.activity, progress)
    }
    async fn list(&self, request: &Request) -> Result<Page, JsValue> {
        let page = self
            .policy
            .checked("pull", async || {
                self.session
                    .socket
                    .request(SocketRequest::States, encode(request)?)
                    .await
            })
            .await?;
        check_sizes(&page)?;
        decode(page)
    }
    async fn decrypt(&self, state: &State) -> Result<Metadata, JsValue> {
        self.cipher()?
            .open(&state.encrypted_metadata, &state.context())
            .await
    }
    fn behind(&self) -> JsValue {
        self.session.host.behind()
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.session.host.waiting(ids.to_vec())
    }
    fn check(&self) -> Result<(), JsValue> {
        self.policy.check("pull")
    }
    fn changed(&self) -> Result<(), JsValue> {
        self.policy.host.app.notify_blocked()
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), JsValue> {
        self.session.host.rollback(encode(&event)?)
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, JsValue> {
        Ok(self.policy.select(path, deleted)?.accept_remote)
    }
    fn managed(&self, path: &str) -> Result<bool, JsValue> {
        Ok(self.policy.select(path, false)?.prefer_remote)
    }
}

impl Workspace for Io {
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        self.session.host.exists(path).await
    }
    fn local_time(&self) -> Result<sync_runtime::rules::LocalTime, JsValue> {
        crate::rules::local_time(self.session.host.now())
    }
    async fn estimate(&self, sizes: &[u64], paths: &[String]) -> Result<f64, JsValue> {
        self.payloads()?.estimate(sizes, paths).await
    }
    async fn reserve(&self, slot: usize, bytes: f64) -> Result<(), JsValue> {
        self.payloads()?.reserve(slot, bytes).await
    }
    async fn hash(&self, slot: usize, path: &str) -> Result<Option<String>, JsValue> {
        self.payloads()?.hash(slot, path).await
    }
    async fn content(&self, slot: usize, request: &Download<'_>) -> Result<(), JsValue> {
        self.payloads()?.content(slot, request).await
    }
    async fn copy(&self, slot: usize, path: &str, destination: &str) -> Result<(), JsValue> {
        self.payloads()?.copy(slot, path, destination).await
    }
    async fn pending_metadata(&self, pending: &Pending) -> Result<Metadata, JsValue> {
        let context = pending
            .context()
            .ok_or_else(|| Error::new("Invalid pending revision"))?;
        self.cipher()?
            .open(&pending.encrypted_metadata, &context)
            .await
    }
    async fn apply(&self, slot: usize, application: &Application) -> Result<AppliedFiles, JsValue> {
        self.policy.check_store("pull")?;
        let io = execute::Io {
            store: self.store.clone(),
            policy: self.policy.clone(),
            host: self.session.host.clone().into(),
            content: self.payloads()?.clone(),
            slot,
        };
        sync_runtime::pull::execute(&io, application).await
    }
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, JsValue> {
        self.payloads()?.merge(slot, id, pending, base).await
    }
    async fn record(
        &self,
        state: &Coordinator,
        slot: usize,
        paths: &[String],
    ) -> Result<(), JsValue> {
        for path in paths {
            let owners = self.policy.host.io.owners(&self.store);
            let io = crate::local::Io::with_cipher(
                self.session.host.clone().into(),
                self.store.clone().into(),
                self.cipher()?,
                &self.policy.host.budget,
            );
            let hash = self.payloads()?.hash(slot, path);
            if sync_runtime::local::events::observe_pull(
                state.clone(),
                owners,
                io,
                path.clone(),
                hash,
            )
            .await?
            {
                self.policy.host.notify_local()?;
            }
        }
        Ok(())
    }
    async fn record_changed(
        &self,
        state: &Coordinator,
        slot: usize,
        error: &JsValue,
    ) -> Result<(), JsValue> {
        let paths: Vec<String> = decode(self.session.host.changed_paths(error)?)?;
        self.record(state, slot, &paths).await
    }
    fn retry(&self, error: &JsValue) -> bool {
        self.session.host.retry(error)
    }
    fn stale(&self) -> JsValue {
        self.session.host.stale()
    }
    fn release(&self, slot: usize) {
        if let Some(content) = self.session.content.get() {
            content.release(slot);
        }
    }
    fn policy(&self) -> Result<String, JsValue> {
        self.session.host.policy()
    }
    fn files_changed(&self, error: &JsValue) -> bool {
        crate::recovery::RecoveryHost::is_changed(self.session.host.as_ref(), error)
    }
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), JsValue> {
        crate::platform::Primitives::download_log(self.session.host.as_ref()).event(
            file.operation,
            &file.path,
            sync_runtime::diagnostics::files::FileStatus::FileSyncFailed { reason },
        )
    }
}
