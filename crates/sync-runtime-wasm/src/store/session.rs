//! Store ownership, persisted vault identity and the cursor of an attached vault.
use crate::{
    local::{decode, encode},
    runtime::SyncRuntime,
};
use js_sys::Promise;
use sync_vault_store::connection::{self, Connection};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::store::Tables, typescript_type = "import('../store/ports').SyncStore")]
    #[derive(Clone)]
    pub type Store;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, catch, js_name = reconcilePhase)]
    pub(crate) fn reconcile_phase(this: &Store) -> Result<Option<js_sys::Function>, JsValue>;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, js_name = scanMetadataConcurrency)]
    pub(crate) fn scan_metadata_concurrency(this: &Store) -> Option<u32>;
    #[cfg(feature = "test-support")]
    #[wasm_bindgen(method, getter, js_name = scanHashConcurrency)]
    pub(crate) fn scan_hash_concurrency(this: &Store) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    pub(crate) async fn close(this: &Store) -> Result<(), JsValue>;
}

impl sync_runtime::SessionStore for Store {
    async fn has_write_journals(&self) -> Result<bool, JsValue> {
        Ok(!self.journal_ids().await?.is_empty())
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), JsValue> {
        self.checkpoint(cursor as f64).await
    }
    async fn marked(&self, ids: &[String]) -> Result<Vec<bool>, JsValue> {
        Ok(self
            .lookup_markers::<serde_json::Value>(ids)
            .await?
            .into_iter()
            .map(|m| m.is_some())
            .collect())
    }
    type Error = JsValue;
    fn changed() -> JsValue {
        js_sys::Error::new(sync_runtime::driver::SESSION_STORE_CHANGED).into()
    }
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<JsValue>> {
        self.unchecked_ref::<crate::store::Tables>()
    }
    fn missing() -> JsValue {
        js_sys::Error::new("Sync store is not initialized.").into()
    }
    fn deferred(&self) -> bool {
        self.deferred_files().is_some()
    }
    async fn cursor(&self) -> Result<u64, JsValue> {
        self.cursor().await
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "{ signal?: AbortSignal; reconciled?: boolean }")]
    pub type AttachOptions;
    #[wasm_bindgen(method, getter)]
    fn signal(this: &AttachOptions) -> Option<AbortSignal>;
    #[wasm_bindgen(method, getter)]
    fn reconciled(this: &AttachOptions) -> Option<bool>;
    #[wasm_bindgen(typescript_type = "AbortSignal")]
    pub type AbortSignal;
    #[wasm_bindgen(method, getter)]
    fn aborted(this: &AbortSignal) -> bool;
    #[wasm_bindgen(method, catch, js_name = readSyncConnection)]
    async fn read_connection(this: &Store) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = readLocalVaultId)]
    async fn read_id(this: &Store) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeSyncConnection)]
    async fn write_connection(this: &Store, connection: JsValue) -> Result<JsValue, JsValue>;
}

impl connection::Store for Store {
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
    async fn close(&self) -> Result<(), JsValue> {
        Store::close(self).await
    }
    async fn write(&self, connection: &Connection) -> Result<(), JsValue> {
        self.write_connection(encode(connection)?).await.map(drop)
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=hasStore)]
    pub fn has_store(&self) -> bool {
        self.store().is_some()
    }

    #[wasm_bindgen(js_name=closeStore, unchecked_return_type="Promise<void>")]
    pub fn close_store(&self) -> Promise {
        if let Ok(run) = self.run() {
            run.scans.reset();
        }
        let engine = self.engine.clone();
        crate::connection::start(async move {
            engine.close_store().await?;
            Ok(JsValue::UNDEFINED)
        })
    }

    #[wasm_bindgen(js_name=attachVault, unchecked_return_type="Promise<string>")]
    pub fn attach_vault(
        &self,
        store: Store,
        remote: js_sys::JsString,
        options: Option<AttachOptions>,
    ) -> Promise {
        let engine = self.engine.clone();
        let run = self.run();
        let coordinator = crate::coordinator::for_store(&store);
        let signal = options.as_ref().and_then(AttachOptions::signal);
        let reconciled = options
            .as_ref()
            .and_then(AttachOptions::reconciled)
            .unwrap_or(false);
        let remote = if remote.is_valid_utf16() {
            Ok(String::from(remote))
        } else {
            Err(js_sys::Error::new("Invalid Unicode in remote vault ID").into())
        };
        // Poll immediately to reserve the binding in caller order.
        crate::connection::start(async move {
            let run = match run {
                Ok(run) => run,
                Err(error) => {
                    if !engine
                        .store()
                        .is_some_and(|current| js_sys::Object::is(&current, &store))
                    {
                        let _ = store.close().await;
                    }
                    return Err(error);
                }
            };
            run.scans.reset();
            engine
                .attach_vault(store, coordinator, remote, &run.app, reconciled, || {
                    signal.as_ref().is_some_and(AbortSignal::aborted)
                })
                .await
                .map(Into::into)
        })
    }

    #[wasm_bindgen(js_name=readLocalVaultId)]
    pub async fn read_local_vault_id(&self) -> Result<String, JsValue> {
        self.engine
            .read_attached(async |store| {
                let connection = connection::Store::read(&store).await?;
                Ok(connection.map(|c| c.local_vault_id).unwrap_or_default())
            })
            .await?
            .ok_or_else(|| js_sys::Error::new("Local sync store is not initialized.").into())
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=getEntryIdForPath, unchecked_return_type="string | null")]
    pub async fn entry_id_for_path(&self, path: &js_sys::JsString) -> Result<JsValue, JsValue> {
        if self.store().is_none() {
            return Ok(JsValue::NULL);
        }
        Ok(self
            .engine
            .entry_id_for_path(crate::rules::path(path)?)
            .await?
            .map(JsValue::from)
            .unwrap_or(JsValue::NULL))
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=getPathForEntryId, unchecked_return_type="string | null")]
    pub async fn path_for_entry(&self, id: String) -> Result<JsValue, JsValue> {
        Ok(self
            .engine
            .path_for_entry(id)
            .await?
            .map(JsValue::from)
            .unwrap_or(JsValue::NULL))
    }

    #[cfg(feature = "test-support")]
    #[wasm_bindgen(js_name=hasPendingMutations)]
    pub async fn pending(&self) -> Result<bool, JsValue> {
        self.engine.has_pending_mutations().await
    }
}
