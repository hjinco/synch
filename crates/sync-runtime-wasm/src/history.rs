use crate::{
    local::{decode, encode},
    operations::Operations,
};
use js_sys::{Error, Reflect};
use sync_runtime::{history::*, mutation::Context};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    pub type Io;
    #[wasm_bindgen(js_name=String,catch)]
    fn describe(error: JsValue) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn one(this: &Io, payload: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn batch(this: &Io, payload: JsValue) -> Result<JsValue, JsValue>;
}
methods!(Reader {
    decrypt(cipher: &str, context: Context<'_>) -> Metadata;
}
    type Error = JsValue;
);

impl Errors for Io {
    type Error = JsValue;

    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}

methods!(Versions {
    list(id: &str, before: Option<&Cursor>, limit: u32) -> Page;
});

methods!(Prepare {
    dirty(id: &str) -> bool;
    reseal(cipher: &str, source: Context<'_>, target: Context<'_>) -> String;
});

methods!(Restore {
    pull() -> ();
    recover() -> ();
}
    // A malformed acknowledgement may follow a committed write. Let the
    // restore logic reconcile it, while propagating transport errors intact.
    async fn one(&self, payload: &Payload) -> Result<Option<Confirmation>, JsValue> {
        let reply = self.one(encode(payload)?).await?;
        Ok(decode(reply).ok())
    }

    async fn batch(&self, payloads: Vec<&Payload>) -> Result<Option<Vec<Reply>>, JsValue> {
        let replies = self.batch(encode(&payloads)?).await?;
        Ok(decode(replies).ok())
    }

    fn message(error: JsValue) -> String {
        if let Some(e) = error.dyn_ref::<Error>() {
            e.message().into()
        } else {
            describe(error).unwrap_or_else(|_| "Could not prepare restore.".into())
        }
    }

    fn recovery_error(message: &str, error: JsValue) -> JsValue {
        let combined = Error::new(&format!("{message} Could not fetch the latest vault changes."));
        let _ = Reflect::set(&combined, &"cause".into(), &Error::new(message));
        let _ = Reflect::set(&combined, &"pullError".into(), &error);
        combined.into()
    }
);

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(js_name=listedHistoryEntry,unchecked_return_type="import('../history-contracts').RestorableEntry | null")]
    pub fn listed_history_entry(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Active | null")]
        row: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&listed(decode(row)?))
    }

    #[wasm_bindgen(js_name=requireHistoryEntry,unchecked_return_type="import('../history-contracts').RestorableEntry")]
    pub fn require_history_entry(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Active | null")]
        row: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&active(decode(row)?).map_err(Error::new)?)
    }
    #[wasm_bindgen(js_name=versionPage,unchecked_return_type="import('../history-contracts').EntryVersionsResponse")]
    pub async fn version_page(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Versions")] io: Io,
        id: String,
        #[wasm_bindgen(
            unchecked_param_type = "import('../history-contracts').EntryVersionPageCursor | null"
        )]
        before: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(
            &page(
                &io,
                &id,
                decode::<Option<Cursor>>(before)?.as_ref(),
                decode(limit)?,
            )
            .await?,
        )
    }
    #[wasm_bindgen(js_name=latestVersion,unchecked_return_type="import('../history-contracts').EntryVersion | null")]
    pub async fn latest_version(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Versions")] io: Io,
        id: String,
    ) -> Result<JsValue, JsValue> {
        encode(&latest(&io, &id).await?)
    }
    #[wasm_bindgen(js_name=deletedFiles,unchecked_return_type="import('../history-contracts').SyncDeletedEntry[]")]
    pub async fn deleted_files(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Reader")] io: Io,
        #[wasm_bindgen(unchecked_param_type = "import('../history-contracts').DeletedEntry[]")]
        rows: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&deleted(&io, decode(rows)?).await?)
    }
    #[wasm_bindgen(js_name=versionPreview,unchecked_return_type="import('./history-ports').Preview")]
    pub async fn version_preview(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Reader")] io: Io,
        id: String,
        #[wasm_bindgen(
            unchecked_param_type = "import('../history-contracts').EntryVersion | null"
        )]
        version: JsValue,
        path: String,
    ) -> Result<JsValue, JsValue> {
        encode(&preview(&io, &id, decode(version)?, path).await?)
    }
    #[wasm_bindgen(js_name=previewImageType)]
    pub fn preview_image_type(&self, header: &[u8]) -> Option<String> {
        image_type(header).map(str::to_owned)
    }
    #[wasm_bindgen(js_name=prepareVersion,unchecked_return_type="import('./history-ports').Prepared")]
    pub async fn prepare_version(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Prepare")] io: Io,
        #[wasm_bindgen(unchecked_param_type = "import('../history-contracts').RestorableEntry")]
        entry: JsValue,
        #[wasm_bindgen(unchecked_param_type = "import('../history-contracts').EntryVersion")]
        version: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&prepare_active(&io, decode(entry)?, decode(version)?).await?)
    }
    #[wasm_bindgen(js_name=restoreVersion)]
    pub async fn restore_version(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Restore")] io: Io,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Prepared")]
        request: JsValue,
    ) -> Result<(), JsValue> {
        restore_active(&io, decode(request)?).await
    }
    #[wasm_bindgen(js_name=restoreDeleted,unchecked_return_type="import('../history-contracts').SyncDeletedEntriesRestoreResult")]
    pub async fn restore_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-ports').Restore")] io: Io,
        #[wasm_bindgen(unchecked_param_type = "import('../history-contracts').RestorableEntry[]")]
        entries: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&restore_deleted(&io, decode(entries)?).await?)
    }
    #[wasm_bindgen(js_name=purgeResult,unchecked_return_type="import('../history-contracts').SyncDeletedEntriesPurgeResult")]
    pub fn purge_result(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "import('../history-contracts').PurgeDeletedEntryPayload[]"
        )]
        entries: JsValue,
        #[wasm_bindgen(
            unchecked_param_type = "import('../history-contracts').PurgeDeletedEntryBatchResult[]"
        )]
        replies: JsValue,
    ) -> Result<JsValue, JsValue> {
        encode(&purged(&decode::<Vec<Entry>>(entries)?, decode(replies).ok()).map_err(Error::new)?)
    }
}
