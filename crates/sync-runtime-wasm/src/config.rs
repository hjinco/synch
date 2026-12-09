use crate::coordinator::Io as Owners;
use crate::crypto::JsBytes;
use js_sys::{Function, Uint8Array};
use std::rc::Rc;
use sync_runtime::{
    blob::Verified,
    mutation::Row,
    operations::config::{self, Vault},
    rules::PathRules,
    store::{EntryRow, Op, Query},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::crypto::KeySource, typescript_type = "import('./host/remote').ConfigIO")]
    pub type Io;
    #[wasm_bindgen(method, getter)]
    fn blobs(this: &Io) -> crate::blob::BlobFetch;
    #[wasm_bindgen(method, catch)]
    fn suppress(this: &Io, path: &str) -> Result<Function, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remove(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn create(this: &Io, path: &str, bytes: &Uint8Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn write(this: &Io, path: &str, bytes: &Uint8Array) -> Result<JsValue, JsValue>;
}

struct Suppression(Function);

impl Drop for Suppression {
    fn drop(&mut self) {
        // The host release callback only decrements the event gate's hold count.
        let _ = self.0.call0(&JsValue::UNDEFINED);
    }
}

struct Adapter {
    runtime: crate::scheduler::Run,
    epoch: u64,
    store: crate::operations::Store,
    authorization: std::cell::OnceCell<js_sys::Promise>,
    cipher: crate::crypto::OperationCipher,
    io: Io,
    owners: Owners,
}
impl Vault for Adapter {
    type Owners = Owners;
    type Bytes = JsBytes;
    type Suppression = Suppression;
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
    async fn list(&self) -> Result<Vec<(String, Option<String>)>, JsValue> {
        let rows: Vec<Row> = self.store.query(Query::Remotes).await?;
        Ok(rows
            .into_iter()
            .map(|row| (row.entry_id, row.path))
            .collect())
    }
    async fn remote(&self, id: &str) -> Result<Option<EntryRow>, JsValue> {
        self.store.query(Query::Remote(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<bool, JsValue> {
        let row: Option<serde_json::Value> = self.store.query(Query::Dirty(id.into())).await?;
        Ok(row.is_some())
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Local(id.into())).await
    }
    async fn current(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.store.query(Query::Entry(id.into())).await
    }
    async fn download(&self, row: &EntryRow, blob: &str) -> Result<Verified<JsBytes>, JsValue> {
        let mismatch = format!(
            "Remote vault config {}@{} hash does not match metadata.",
            row.entry_id, row.revision
        );
        self.runtime.check_store(self.epoch)?;
        let cipher = self.cipher.get(|| crate::crypto::open_cipher(&self.io))?;
        let js = self.io.blobs();
        let authorization = match self.authorization.get() {
            Some(token) => token.clone(),
            None => {
                let token = js.authorize()?;
                self.authorization.get_or_init(|| token).clone()
            }
        };
        let fetch = crate::blob::JsFetch {
            js,
            authorization,
            cipher,
        };
        sync_runtime::blob::download(&fetch, blob, row.hash.as_deref(), &mismatch, true).await
    }
    fn suppress(&self, path: &str) -> Result<Suppression, JsValue> {
        self.runtime.check_store(self.epoch)?;
        self.io.suppress(path).map(Suppression)
    }
    async fn remove(&self, path: &str) -> Result<(), JsValue> {
        self.runtime.check_store(self.epoch)?;
        self.io.remove(path).await.map(drop)
    }
    async fn create(&self, path: &str, bytes: &JsBytes) -> Result<bool, JsValue> {
        self.runtime.check_store(self.epoch)?;
        self.io
            .create(path, &bytes.0)
            .await?
            .as_bool()
            .ok_or_else(|| js_sys::Error::new("Invalid conditional write result").into())
    }
    async fn write(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        self.runtime.check_store(self.epoch)?;
        self.io.write(path, &bytes.0).await.map(drop)
    }
    async fn commit(&self, entry: EntryRow, ciphertext: Option<JsBytes>) -> Result<(), JsValue> {
        let mut blobs = Vec::new();
        if let Some(bytes) = ciphertext {
            let id = entry
                .blob_id
                .as_deref()
                .ok_or_else(|| js_sys::Error::new("Missing config blob ID"))?;
            let hash = entry
                .hash
                .as_deref()
                .ok_or_else(|| js_sys::Error::new("Missing config hash"))?;
            blobs.push(crate::blob::remote_blob(
                id,
                hash,
                &entry.entry_id,
                &bytes,
                js_sys::Date::now(),
            )?);
        }
        let op = Op::Upsert {
            entry,
            local_path: None,
            with_blob: !blobs.is_empty(),
        };
        if !self.store.run_with(op, blobs).await? {
            return Err(js_sys::Error::new("Could not save restored vault config").into());
        }
        Ok(())
    }
}

pub(crate) async fn restore(
    runtime: &crate::scheduler::Run,
    io: Io,
    ids: Option<Vec<String>>,
) -> Result<usize, JsValue> {
    let store = runtime.store()?;
    let adapter = Adapter {
        epoch: runtime.engine.core.store_epoch(),
        runtime: runtime.clone(),
        owners: runtime.io.owners(&store)?,
        store,
        io,
        cipher: Default::default(),
        authorization: Default::default(),
    };
    config::apply(&runtime.state()?, &adapter, ids).await
}
