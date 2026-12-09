use super::{encode, storage::from};
use crate::{crypto::SyncCipher, operations::SyncRuntime, store::Tables};
use js_sys::Error;
use serde_json::Value;
use sync_runtime::push::{
    blocked::{self, Blocked, Reason, Remote},
    ports::BlockedStore,
};
use sync_runtime::store::Query;
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./store/records').SyncBlockedSyncFile[]")]
    pub type Files;
}

impl BlockedStore for Tables {
    type Error = JsValue;
    type Rows = std::vec::IntoIter<Result<Blocked, JsValue>>;

    async fn blocked(&self, reason: Reason) -> Result<Self::Rows, JsValue> {
        let rows: Vec<Value> = self.query(Query::Blocked(reason_name(reason)?)).await?;
        Ok(rows.into_iter().map(from).collect::<Vec<_>>().into_iter())
    }

    type Pages = std::vec::IntoIter<Result<Vec<Remote>, JsValue>>;

    async fn remote_pages(&self) -> Result<Self::Pages, JsValue> {
        let rows: Vec<Remote> = self.query(Query::Remotes).await?;
        Ok(vec![Ok(rows)].into_iter())
    }
}

fn reason_name(reason: Reason) -> Result<String, JsValue> {
    serde_json::to_value(reason)
        .ok()
        .and_then(|value| value.as_str().map(str::to_owned))
        .ok_or_else(|| Error::new("Invalid blocked reason").into())
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=listBlockedSyncFiles)]
    pub async fn list_blocked(&self) -> Result<Files, JsValue> {
        let Some(store) = self.store() else {
            return Ok(js_sys::Array::new().unchecked_into());
        };
        let cipher = self.run()?.io.history().cipher()?;
        self.list_blocked_files(store.unchecked_into(), &cipher)
            .await
    }

    #[wasm_bindgen(js_name = listBlockedFiles)]
    pub async fn list_blocked_files(
        &self,
        store: Tables,
        cipher: &SyncCipher,
    ) -> Result<Files, JsValue> {
        let warnings = blocked::list(&store, cipher)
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
        store: Tables,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Result<usize, JsValue> {
        unblock(&state.0, &owners, &store, limit).await
    }
}

pub(crate) async fn unblock(
    state: &sync_runtime::coordinator::Coordinator,
    owners: &crate::coordinator::Io,
    store: &Tables,
    limit: JsValue,
) -> Result<usize, JsValue> {
    let limit = super::exact(&limit)?;
    let rows: Vec<Value> = store
        .query(Query::Blocked(reason_name(Reason::FileTooLarge)?))
        .await?;
    let versions = rows.into_iter().map(from).collect::<Result<Vec<_>, _>>()?;
    sync_runtime::push::workspace::unblock(state, owners, store, versions, limit).await
}
