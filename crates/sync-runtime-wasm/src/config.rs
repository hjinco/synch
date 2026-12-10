use crate::coordinator::Owners;
use crate::crypto::JsBytes;
use std::rc::Rc;
use sync_runtime::vault;
use sync_runtime::{
    blob::Verified,
    operations::config::{self, Vault},
    rules::PathRules,
    store::{EntryRow, Query},
};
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
    runtime: crate::scheduler::Run,
    policy: crate::rules::Policy,
    store: crate::operations::Store,
    authorization: std::cell::OnceCell<js_sys::Promise>,
    cipher: crate::crypto::OperationCipher,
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
            sync_runtime::operations::Runtime::current_rules(&self.runtime)?
                .rules
                .clone(),
        )
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, query: Query) -> Result<T, JsValue> {
        self.store.query(query).await
    }
    async fn download(&self, row: &EntryRow, blob: &str) -> Result<Verified<JsBytes>, JsValue> {
        let mismatch = format!(
            "Remote vault config {}@{} hash does not match metadata.",
            row.entry_id, row.revision
        );
        self.policy.check_store("local work")?;
        let cipher = self.cipher.get(|| crate::crypto::open_cipher(&self.io))?;
        let js = crate::blob::BlobFetch::from(self.io.clone());
        let authorization = match self.authorization.get() {
            Some(token) => token.clone(),
            None => {
                let token = js.authorize("download")?;
                self.authorization.get_or_init(|| token).clone()
            }
        };
        let fetch = crate::blob::JsFetch {
            transfers: self.runtime.live.transfers.clone(),
            js,
            authorization,
            cipher,
        };
        sync_runtime::blob::download(&fetch, blob, row.hash.as_deref(), &mismatch, true).await
    }
    fn event_gate(&self) -> Result<&sync_runtime::local::events::EventGate, JsValue> {
        self.policy.check_store("local work")?;
        Ok(self.runtime.engine.event_gate())
    }
    async fn remove(&self, path: &str) -> Result<(), JsValue> {
        self.policy.check_store("local work")?;
        vault::remove(&self.io.writer(), path).await.map(drop)
    }
    async fn create(&self, path: &str, bytes: &JsBytes) -> Result<bool, JsValue> {
        self.policy.check_store("local work")?;
        vault::create(&self.io.writer(), path, bytes, &self.io.uuid()?).await
    }
    async fn write(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        self.policy.check_store("local work")?;
        vault::write(&self.io.writer(), path, bytes).await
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
    runtime: &crate::scheduler::Run,
    io: Io,
    ids: Option<Vec<String>>,
) -> Result<usize, JsValue> {
    let store = runtime.store()?;
    let adapter = Adapter {
        policy: crate::rules::Policy::new(runtime, false),
        runtime: runtime.clone(),
        owners: runtime.io.owners(&store),
        store,
        io,
        cipher: Default::default(),
        authorization: Default::default(),
    };
    config::apply(&runtime.state()?, &adapter, ids).await
}
