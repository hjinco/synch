use crate::rules::path as valid;
use crate::{
    connection::Socket,
    crypto::SyncCipher,
    local::{decode, encode},
    runtime::SyncRuntime,
    session::Run,
};
use js_sys::{Error, JsString, Promise, Reflect, Uint8Array};
use serde::{Serialize, de::DeserializeOwned};
use sync_content::Context;
use sync_protocol::{realtime::Request as SocketRequest, transport::v3::Remote};
use sync_runtime::{
    history::*,
    transfer::{AuxiliaryHost as _, PullMode, v3},
};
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

    async fn deleted_path(
        &self,
        wire: &str,
        context: Context<'_>,
        sealed: Option<&sync_content::v3::EncryptedRevision>,
    ) -> Result<String, JsValue> {
        let Some(sealed) = sealed else {
            return Ok(self.decrypt(wire, context).await?.path);
        };
        let vault = sync_vault_store::connection::Store::read(&self.run.store()?)
            .await?
            .ok_or_else(|| Session::invalid("Missing vault attachment"))?
            .remote_vault_id
            .parse()
            .map_err(Session::invalid)?;
        let revision = sync_content::v3::Revision {
            entry_id: context.entry_id.parse().map_err(Session::invalid)?,
            op: context.op,
            revision: context.revision,
            content_ref: None,
        };
        let meta = self
            .cipher()?
            .inner()
            .v3(vault, sync_runtime::VAULT_KEY_VERSION)
            .open_revision(revision, sealed)
            .await
            .map_err(|e| e.into_host(Session::invalid))?;
        Ok(meta.path)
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
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<JsValue>> {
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
    fn protocol(&self) -> Result<sync_protocol::realtime::SyncProtocol, JsValue> {
        use sync_runtime::driver::connection::Socket as _;
        Ok(self.socket.negotiated()?.protocol)
    }
    async fn restore_v3(
        &self,
        path: &str,
        entry: &Entry,
        version: &Version,
    ) -> Result<(), JsValue> {
        Box::pin(v3::history::restore(
            &self.run,
            &self.socket,
            path,
            entry,
            version,
        ))
        .await
    }
    async fn restore_deleted_v3(&self, entries: Vec<Entry>) -> Result<Restored, JsValue> {
        Box::pin(v3::history::restore_deleted(
            &self.run,
            &self.socket,
            entries,
            Self::message,
        ))
        .await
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
        Box::pin(sync_runtime::transfer::pull_session(
            &self.run,
            &self.socket,
            PullMode::History,
        ))
        .await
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
    async fn retained(
        &self,
        remote: Remote,
    ) -> Result<(String, Content<crate::crypto::JsBytes, JsValue>), JsValue> {
        use sync_platform::Bytes;
        self.run
            .with_history(async |socket| {
                Box::pin(v3::history::preview(
                    &self.run,
                    &socket,
                    remote,
                    |path, bytes| {
                        let content = classify(crate::crypto::JsBytes::from_vec(bytes), |bytes| {
                            self.text(bytes)
                        })?;
                        Ok((path, content))
                    },
                ))
                .await
            })
            .await
    }

    type Fetch = crate::blob::JsFetch;
    type Text = JsValue;

    async fn fetch(
        &self,
        store: sync_runtime::driver::StoreWatch,
        source: sync_protocol::realtime::ReadSource,
        expected: Option<u64>,
    ) -> Result<(Self::Fetch, sync_resources::memory::Hold), JsValue> {
        use sync_protocol::realtime::ReadSource;
        let source = match source {
            ReadSource::Standalone => {
                self.with_session(async |session| Ok(ReadSource::Session(session.protocol()?)))
                    .await?
            }
            source => source,
        };
        let hold = crate::blob::reserve_auxiliary(&self.run, expected).await?;
        let fetch = crate::blob::JsFetch::new(
            &self.run,
            store,
            source,
            expected,
            self.host.clone().into(),
            self.cipher()?,
        )?;
        Ok((fetch, hold))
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
