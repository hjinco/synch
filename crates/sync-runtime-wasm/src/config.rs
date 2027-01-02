use crate::coordinator::Owners;
use crate::crypto::JsBytes;
use std::rc::Rc;
use sync_content::blob::Verified;
use sync_rules::PathRules;
use sync_runtime::session::config::Vault;
use sync_vault_store::{EntryRow, read};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = crate::platform::Primitives,
        extends = crate::crypto::KeySource,
        extends = crate::blob::BlobFetch
    )]
    #[derive(Clone)]
    pub type Io;

}

struct Adapter {
    runtime: crate::session::Run,

    store: crate::store::Store,
    watch: sync_runtime::driver::StoreWatch,
    source: sync_protocol::realtime::ReadSource,
    fetch: std::cell::OnceCell<crate::blob::JsFetch>,
    io: Io,
    owners: Owners,
}
impl Vault for Adapter {
    type Owners = Owners;
    type Bytes = JsBytes;
    fn owners(&self) -> &Owners {
        &self.owners
    }
    fn rules(&self) -> Result<Rc<PathRules>, JsValue> {
        Ok(
            sync_runtime::session::RulesHost::current_rules(&self.runtime)?
                .rules
                .clone(),
        )
    }
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output, JsValue> {
        self.store.query(query).await
    }
    async fn reserve_config(&self) -> Result<sync_resources::memory::Hold, JsValue> {
        crate::blob::reserve_auxiliary(&self.runtime, None).await
    }
    async fn download(&self, row: &EntryRow, blob: &str) -> Result<Verified<JsBytes>, JsValue> {
        let mismatch = format!(
            "Remote vault config {}@{} hash does not match metadata.",
            row.entry_id, row.revision
        );

        // All files in one restore use the same authorization and route.
        let fetch = match self.fetch.get() {
            Some(fetch) => fetch,
            None => {
                let fetch = crate::blob::JsFetch::new(
                    &self.runtime,
                    self.watch.clone(),
                    self.source,
                    None,
                    self.io.clone().into(),
                    crate::crypto::open_cipher(&self.io)?,
                )?;
                self.fetch.get_or_init(|| fetch)
            }
        };
        sync_content::blob::download(fetch, blob, row.hash.as_deref(), &mismatch, true).await
    }
    fn event_gate(&self) -> Result<&sync_runtime::local::events::EventGate, JsValue> {
        Ok(self.runtime.engine.event_gate())
    }
    async fn remove(&self, path: &str) -> Result<(), JsValue> {
        sync_vault_io::remove(&self.io.writer(), path)
            .await
            .map(drop)
    }
    async fn create(&self, path: &str, bytes: &JsBytes) -> Result<bool, JsValue> {
        sync_vault_io::create(&self.io.writer(), path, bytes, &self.io.uuid()?).await
    }
    async fn write(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        sync_vault_io::write(&self.io.writer(), path, bytes).await
    }
    type Tables = crate::store::Tables;
    fn tables(&self) -> &Self::Tables {
        self.store.as_ref()
    }
    fn now(&self) -> f64 {
        js_sys::Date::now()
    }
    fn invalid(message: &'static str) -> JsValue {
        js_sys::Error::new(message).into()
    }
}

pub(crate) async fn restore(
    runtime: &crate::session::Run,
    io: Io,
    ids: Option<Vec<String>>,
    source: sync_protocol::realtime::ReadSource,
) -> Result<usize, JsValue> {
    runtime
        .engine
        .restore_config(runtime, ids, |store, watch| Adapter {
            runtime: runtime.clone(),
            owners: runtime.io.owners(&store),
            store,
            io,
            watch,
            source,
            fetch: Default::default(),
        })
        .await
}
