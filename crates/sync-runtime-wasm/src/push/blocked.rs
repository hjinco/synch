use super::{Reader, decode, encode, get};
use crate::operations::Operations;
use js_sys::{Array, Error};
use sync_runtime::push::{
    blocked::{self, Blocked, Reason, Remote},
    ports::{BlockedStore, MetadataContext, MetadataReader},
};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        typescript_type = "Pick<import('../store/ports').SyncStore, 'listBlockedDirtyEntriesByReason'>"
    )]
    pub type Mutations;
    #[wasm_bindgen(
        extends = Mutations,
        typescript_type = "Pick<import('../store/ports').SyncStore, 'listBlockedDirtyEntriesByReason' | 'listRemoteStates'>"
    )]
    pub type Store;
    #[wasm_bindgen(method, catch, js_name = listBlockedDirtyEntriesByReason)]
    async fn read_blocked(this: &Mutations, reason: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name = listRemoteStates)]
    async fn remote(this: &Store) -> Result<JsValue, JsValue>;

    #[wasm_bindgen(typescript_type = "import('../store/records').SyncBlockedSyncFile[]")]
    pub type Files;

}

impl BlockedStore for Store {
    type Error = JsValue;

    type Rows = Box<dyn Iterator<Item = Result<Blocked, JsValue>>>;

    async fn blocked(&self, reason: Reason) -> Result<Self::Rows, JsValue> {
        let rows = self
            .read_blocked(encode(&reason)?)
            .await?
            .dyn_into::<Array>()?;
        Ok(Box::new(
            (0..rows.length()).map(move |i| decode(&rows.get(i))),
        ))
    }

    type Pages = Box<dyn Iterator<Item = Result<Vec<Remote>, JsValue>>>;

    async fn remote_pages(&self) -> Result<Self::Pages, JsValue> {
        let rows = self.remote().await?.dyn_into::<Array>()?;
        const PAGE: u32 = 256;
        Ok(Box::new((0..rows.length()).step_by(PAGE as usize).map(
            move |start| decode(&rows.slice(start, start.saturating_add(PAGE))),
        )))
    }
}

impl MetadataReader for Reader {
    type Error = JsValue;
    async fn path(&self, ciphertext: &str, context: &MetadataContext) -> Result<String, JsValue> {
        let metadata = self.decrypt(ciphertext, encode(context)?).await?;
        decode(&get(&metadata, "path")?)
    }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name = listBlockedFiles)]
    pub async fn list_blocked_files(&self, store: Store, crypto: Reader) -> Result<Files, JsValue> {
        let warnings = blocked::list(&store, &crypto)
            .await
            .map_err(|error| match error {
                blocked::ListError::Dependency(original) => original,
                blocked::ListError::Invalid(message) => Error::new(message).into(),
            })?;
        Ok(encode(&warnings)?.unchecked_into())
    }

    #[wasm_bindgen(js_name=unblockUploads)]
    pub async fn unblock_uploads(
        &self,
        state: &crate::coordinator::StateCoordinator,
        owners: crate::coordinator::Io,
        #[wasm_bindgen(
            unchecked_param_type = "Pick<import('../store/ports').SyncStore, 'listBlockedDirtyEntriesByReason' | 'getDirtyEntryMutation' | 'updateDirtyEntry'>"
        )]
        store: super::acceptance::Store,
        limit: u64,
    ) -> Result<usize, JsValue> {
        let reader: &Mutations = store.unchecked_ref();
        let rows = reader
            .read_blocked(encode(&Reason::FileTooLarge)?)
            .await?
            .dyn_into::<Array>()?;
        let versions = rows
            .iter()
            .map(|row| decode(&row))
            .collect::<Result<Vec<_>, _>>()?;
        sync_runtime::push::workspace::unblock(&state.0, &owners, &store, versions, limit).await
    }
}
