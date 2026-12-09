use crate::store::Tables;
use sync_runtime::{
    push::storage::{Backend, MergeBase},
    store::{Op, Query},
};
use wasm_bindgen::JsValue;
impl Backend for Tables {
    type Error = JsValue;
    type Bytes = crate::crypto::JsBytes;
    async fn commit_push(
        &self,
        batch: Vec<sync_runtime::store::PushWrite>,
        blobs: &[Option<MergeBase<Self::Bytes>>],
    ) -> Result<bool, JsValue> {
        let blobs = blobs
            .iter()
            .map(|b| b.as_ref().map_or(Ok(JsValue::NULL), merge_base))
            .collect::<Result<Vec<_>, _>>()?;
        self.run_with(Op::CommitPush(batch), blobs).await
    }
    fn invalid(message: &str) -> JsValue {
        js_sys::Error::new(message).into()
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T, JsValue> {
        self.query(q).await
    }
    async fn run(&self, op: Op) -> Result<bool, JsValue> {
        self.run(op).await
    }
}

fn merge_base(blob: &MergeBase<crate::crypto::JsBytes>) -> Result<JsValue, JsValue> {
    let row = js_sys::Object::new();
    let set = |key: &str, value: &JsValue| js_sys::Reflect::set(&row, &key.into(), value);
    set("blobId", &blob.blob_id.as_str().into())?;
    set("hash", &blob.hash.as_str().into())?;
    set("encryptedBytes", &blob.bytes.0)?;
    set("role", &"remote".into())?;
    set("refEntryId", &blob.entry_id.as_str().into())?;
    set("cachedAt", &blob.cached_at.into())?;
    Ok(row.into())
}
