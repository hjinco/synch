use crate::rules::path as valid;
use crate::{
    connection::Socket,
    crypto::SyncCipher,
    local::{decode, encode},
    operations::SyncRuntime,
    scheduler::Run,
};
use js_sys::{Error, JsString, Promise, Reflect, Uint8Array};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::application::{AuxiliaryHost as _, TransferHost as _};
use sync_runtime::realtime::Request as SocketRequest;
use sync_runtime::{history::*, mutation::Context, operations::PullMode};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::crypto::KeySource, extends = crate::blob::BlobFetch)]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method, catch)]
    fn text(this: &Host, bytes: &Uint8Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name=String,catch)]
    fn describe(error: JsValue) -> Result<String, JsValue>;

}

pub(crate) struct Io {
    host: Host,
    run: Run,
    history: History<JsValue>,
    cipher: crate::crypto::OperationCipher,
}

impl Run {
    pub(crate) fn history(&self) -> Io {
        Io {
            host: self.vault.clone().into(),
            run: self.clone(),
            history: self.engine.history(Session::invalid),
            cipher: Default::default(),
        }
    }
}

impl Reader for Io {
    type Error = JsValue;
    async fn decrypt(&self, envelope: &str, context: Context<'_>) -> Result<Metadata, JsValue> {
        let metadata = self.cipher()?.open(envelope, &context).await?;
        Ok(Metadata {
            path: metadata.path,
            hash: metadata.hash,
        })
    }
}

impl Io {
    pub(crate) fn cipher(&self) -> Result<SyncCipher, JsValue> {
        self.cipher.get(|| crate::crypto::open_cipher(&self.host))
    }
    fn store(&self) -> Result<Store, JsValue> {
        Ok(Store {
            tables: self.run.store()?.into(),
            cipher: self.cipher()?,
        })
    }
}

struct Store {
    tables: crate::store::Tables,
    cipher: SyncCipher,
}
impl Errors for Store {
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}
impl Stored for Store {
    fn tables(&self) -> &impl sync_runtime::store::Tables<Error: Into<JsValue>> {
        &self.tables
    }
    async fn rebind(
        &self,
        envelope: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, JsValue> {
        self.cipher.rebind(envelope, &source, &target).await
    }
}

pub(crate) struct Session {
    run: Run,
    socket: Socket,
}

impl Sessions for Io {
    type Error = JsValue;
    type Session = Session;

    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Session) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        self.run
            .with_history(async |socket| {
                work(Session {
                    run: self.run.clone(),
                    socket,
                })
                .await
            })
            .await
    }
}

impl Errors for Session {
    type Error = JsValue;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
}

impl Transport for Session {
    fn protocol(&self) -> Result<sync_runtime::realtime::SyncProtocol, JsValue> {
        use sync_runtime::scheduler::connection::Socket as _;
        Ok(self.socket.negotiated()?.protocol)
    }
    type Value = JsValue;
    async fn request(
        &self,
        kind: SocketRequest,
        payload: &(impl Serialize + ?Sized),
    ) -> Result<JsValue, JsValue> {
        self.socket.request(kind, encode(payload)?).await
    }
    fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
        decode(value)
    }
}
impl Recovery for Session {
    async fn pull(&self) -> Result<(), JsValue> {
        // A restore can run a complete pull while its history session and local
        // queue are suspended. Keep the transfer state off the Wasm call stack.
        Box::pin(self.run.pull_session(&self.socket, PullMode::History)).await
    }

    fn sync_active(&self) -> bool {
        self.run.engine.active()
    }

    fn schedule_pull(&self) {
        drop(self.run.request_pull());
    }

    fn message(error: JsValue) -> String {
        if let Some(e) = error.dyn_ref::<Error>() {
            e.message().into()
        } else {
            describe(error).unwrap_or_else(|_| "Could not prepare restore.".into())
        }
    }

    fn recovery_error(message: &str, error: JsValue) -> JsValue {
        let combined = Error::new(&format!(
            "{message} Could not fetch the latest vault changes."
        ));
        let _ = Reflect::set(&combined, &"cause".into(), &Error::new(message));
        let _ = Reflect::set(&combined, &"pullError".into(), &error);
        combined.into()
    }
}

impl PreviewHost for Io {
    type Fetch = crate::blob::JsFetch;
    type Text = JsValue;

    fn fetch(
        &self,
        store: sync_runtime::scheduler::StoreWatch,
        source: sync_runtime::realtime::ReadSource,
    ) -> Result<Self::Fetch, JsValue> {
        crate::blob::JsFetch::new(
            &self.run,
            store,
            source,
            self.host.clone().into(),
            self.cipher()?,
        )
    }
    fn text(&self, bytes: &crate::crypto::JsBytes) -> Result<Option<JsValue>, JsValue> {
        let text = self.host.text(&bytes.0)?;
        Ok((!text.is_null()).then_some(text))
    }
}

fn render(preview: Rendered<crate::crypto::JsBytes, JsValue>) -> Result<JsValue, JsValue> {
    let result = encode(&serde_json::json!({
        "path": preview.path, "reason": preview.reason, "capturedAt": preview.captured_at
    }))?;
    let set = |key: &str, value: &JsValue| Reflect::set(&result, &key.into(), value);
    match preview.content {
        Content::Image { mime, bytes } => {
            set("status", &"image".into())?;
            set("mimeType", &mime.into())?;
            set("bytes", &bytes.0)?;
        }
        Content::Text(text) => {
            set("status", &"text".into())?;
            set("text", &text)?;
        }
        Content::Unavailable(message) => {
            set("status", &"unavailable".into())?;
            set("message", &message.into())?;
        }
    }
    Ok(result)
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(js_name=listEntryVersionsForPath,unchecked_return_type="Promise<import('../types').SyncEntryVersionsPage | null>")]
    pub fn list_versions_for_path(
        &self,
        path: JsString,
        #[wasm_bindgen(unchecked_param_type = "import('../types').EntryVersionPageCursor | null")]
        before: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            let path = valid(&path)?;
            encode(
                &io.history
                    .list_versions(&io.store()?, &io, path, decode(before)?, decode(limit)?)
                    .await?,
            )
        })
    }

    #[wasm_bindgen(js_name=previewEntryVersionForPath,unchecked_return_type="import('../types').SyncEntryVersionPreview")]
    pub async fn preview_version(
        &self,
        path: JsString,
        #[wasm_bindgen(unchecked_param_type = "import('../types').EntryVersion")] version: JsValue,
    ) -> Result<JsValue, JsValue> {
        let path = valid(&path)?;
        let run = self.run()?;
        let io = run.history();
        render(
            io.history
                .preview_version(&io.store()?, &io, path, decode(version)?)
                .await?,
        )
    }

    #[wasm_bindgen(js_name=previewDeletedEntry,unchecked_return_type="Promise<import('../types').SyncEntryVersionPreview>")]
    pub fn preview_deleted(&self, id: String, fallback: JsString) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            let fallback = valid(&fallback)?;
            render(io.history.preview_deleted(&io, &io, &id, fallback).await?)
        })
    }

    #[wasm_bindgen(js_name=listDeletedEntries,unchecked_return_type="Promise<import('../types').SyncDeletedEntriesPage>")]
    pub fn list_deleted(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('../types').DeletedEntryPageCursor | null")]
        before: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            encode(
                &io.history
                    .list_deleted(&io, &io, decode(before)?, decode(limit)?)
                    .await?,
            )
        })
    }

    #[wasm_bindgen(js_name=restoreEntryVersionForPath)]
    pub async fn restore_version_for_path(
        &self,
        path: JsString,
        #[wasm_bindgen(unchecked_param_type = "import('../types').EntryVersion")] version: JsValue,
    ) -> Result<(), JsValue> {
        let path = valid(&path)?;
        let run = self.run()?;
        let io = run.history();
        io.history
            .restore_version(run, &io, &path, || Ok((io.store()?, decode(version)?)))
            .await
    }

    #[wasm_bindgen(js_name=restoreDeletedEntries,unchecked_return_type="import('../types').SyncDeletedEntriesRestoreResult")]
    pub async fn restore_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('../types').RestorableEntry[]")]
        entries: JsValue,
    ) -> Result<JsValue, JsValue> {
        let run = self.run()?;
        let io = run.history();
        encode(
            &io.history
                .restore_entries(run, &io, || Ok((io.store()?, decode(entries)?)))
                .await?,
        )
    }

    #[wasm_bindgen(js_name=purgeDeletedEntries,unchecked_return_type="Promise<import('../types').SyncDeletedEntriesPurgeResult>")]
    pub fn purge_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('../types').PurgeDeletedEntryPayload[]")]
        entries: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            encode(&io.history.purge_entries(&io, decode(entries)?).await?)
        })
    }
}
