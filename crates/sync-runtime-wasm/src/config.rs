use crate::{
    coordinator::Io as Owners,
    local::{decode, encode},
};
use std::rc::Rc;
use sync_runtime::{
    mutation::Row,
    operations::config::{self, Vault},
    rules::PathRules,
    store::Query,
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./operation-ports').ConfigIO")]
    pub type Io;
    #[wasm_bindgen(method, getter)]
    fn owners(this: &Io) -> Owners;
    #[wasm_bindgen(method, getter)]
    fn tables(this: &Io) -> crate::store::Tables;
    #[wasm_bindgen(method, catch)]
    fn rules(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, getter)]
    fn blobs(this: &Io) -> crate::blob::BlobFetch;
    #[wasm_bindgen(method, catch)]
    fn cipher(this: &Io) -> Result<crate::crypto::SyncCipher, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn install(
        this: &Io,
        row: JsValue,
        content: JsValue,
        absent: bool,
    ) -> Result<JsValue, JsValue>;
}

struct Adapter {
    io: Io,
    owners: Owners,
}
impl Vault for Adapter {
    type Owners = Owners;
    type Content = JsValue;
    fn owners(&self) -> &Owners {
        &self.owners
    }
    fn rules(&self) -> Result<Rc<PathRules>, JsValue> {
        crate::operations::parse_rules(self.io.rules()?).map(Rc::new)
    }
    async fn list(&self) -> Result<Vec<(String, Option<String>)>, JsValue> {
        let rows: Vec<Row> = self.io.tables().query(Query::Remotes).await?;
        Ok(rows
            .into_iter()
            .map(|row| (row.entry_id, row.path))
            .collect())
    }
    async fn remote(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.io.tables().query(Query::Remote(id.into())).await
    }
    async fn dirty(&self, id: &str) -> Result<bool, JsValue> {
        let row: Option<serde_json::Value> =
            self.io.tables().query(Query::Dirty(id.into())).await?;
        Ok(row.is_some())
    }
    async fn local(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.io.tables().query(Query::Local(id.into())).await
    }
    async fn current(&self, id: &str) -> Result<Option<Row>, JsValue> {
        self.io.tables().query(Query::Entry(id.into())).await
    }
    /// The verified bytes and the envelope, which becomes the merge base.
    async fn download(&self, row: &Row) -> Result<JsValue, JsValue> {
        let blob = row
            .blob_id
            .as_deref()
            .ok_or_else(|| js_sys::Error::new("Missing vault config blob"))?;
        let mismatch = format!(
            "Remote vault config {}@{} hash does not match metadata.",
            row.entry_id,
            row.revision.unwrap_or_default()
        );
        let fetch = crate::blob::JsFetch {
            js: self.io.blobs(),
            cipher: self.io.cipher()?,
        };
        let verified =
            sync_runtime::blob::download(&fetch, blob, row.hash.as_deref(), &mismatch, true)
                .await?;
        let content = js_sys::Object::new();
        let set = |target: &js_sys::Object, key: &str, value: &JsValue| {
            js_sys::Reflect::set(target, &key.into(), value).map(drop)
        };
        set(&content, "bytes", &verified.bytes.0)?;
        if let Some(ciphertext) = verified.ciphertext {
            let base = js_sys::Object::new();
            set(&base, "blobId", &blob.into())?;
            set(&base, "hash", &verified.hash.into())?;
            set(&base, "encryptedBytes", &ciphertext.0)?;
            set(&base, "role", &"remote".into())?;
            set(&base, "refEntryId", &row.entry_id.as_str().into())?;
            set(&content, "mergeBase", &base)?;
        }
        Ok(content.into())
    }
    async fn install(
        &self,
        row: Row,
        content: Option<JsValue>,
        absent: bool,
    ) -> Result<bool, JsValue> {
        decode(
            self.io
                .install(encode(&row)?, content.unwrap_or(JsValue::NULL), absent)
                .await?,
        )
    }
}

pub(crate) async fn restore(
    state: &sync_runtime::coordinator::Coordinator,
    io: Io,
    ids: Option<Vec<String>>,
) -> Result<usize, JsValue> {
    let owners = io.owners();
    config::apply(state, &Adapter { io, owners }, ids).await
}
