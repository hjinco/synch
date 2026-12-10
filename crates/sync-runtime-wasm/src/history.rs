use crate::rules::path as valid;
use crate::{
    connection::Socket,
    crypto::SyncCipher,
    local::{decode, encode},
    operations::SyncRuntime,
    scheduler::Run,
};
use js_sys::{Error, JsString, Promise, Reflect, Uint8Array};
use serde::Deserialize;
use sync_runtime::operations::{LocalHost, StoreWatch};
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
    store_watch: StoreWatch,
    cipher: crate::crypto::OperationCipher,
}

impl Run {
    pub(crate) fn history(&self) -> Io {
        Io {
            host: self.vault.clone().into(),
            run: self.clone(),
            store_watch: self.engine.core.watch_store(),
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
    fn store(&self) -> Result<store::Store, JsValue> {
        Ok(store::Store {
            tables: self.run.store()?.into(),
            cipher: self.cipher()?,
        })
    }
}

mod store {
    use super::{Active, Context, Errors, Local, Prepare, SyncCipher};
    use serde_json::Value;
    use sync_runtime::store::Query;
    use wasm_bindgen::prelude::*;

    /// Reseals metadata with the vault cipher. Rows come from the host tables.
    pub struct Store {
        pub tables: crate::store::Tables,
        pub cipher: SyncCipher,
    }
    impl Errors for Store {
        type Error = JsValue;
        fn invalid(message: &str) -> JsValue {
            js_sys::Error::new(message).into()
        }
    }
    impl Local for Store {
        async fn entry(&self, path: &str) -> Result<Option<Active>, JsValue> {
            self.tables.query(Query::EntryAt(path.into())).await
        }
    }
    impl Prepare for Store {
        async fn dirty(&self, id: &str) -> Result<bool, JsValue> {
            let row: Option<Value> = self.tables.query(Query::Dirty(id.into())).await?;
            Ok(row.is_some())
        }
        async fn reseal(
            &self,
            envelope: &str,
            source: Context<'_>,
            target: Context<'_>,
        ) -> Result<String, JsValue> {
            self.cipher.rebind(envelope, &source, &target).await
        }
    }
}

pub(crate) struct Session {
    run: Run,
    socket: Socket,
    store_watch: StoreWatch,
}

fn changed() -> JsValue {
    Error::new(sync_runtime::operations::SESSION_STORE_CHANGED).into()
}

impl Session {
    async fn request(&self, kind: SocketRequest, payload: JsValue) -> Result<JsValue, JsValue> {
        self.store_watch
            .during(changed, async || self.socket.request(kind, payload).await)
            .await
    }
}

impl Sessions for Io {
    type Error = JsValue;
    type Session = Session;

    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Session) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        self.store_watch.check(changed)?;
        self.run
            .session(true, async |socket| {
                work(Session {
                    run: self.run.clone(),
                    store_watch: self.store_watch.clone(),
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

impl Versions for Session {
    async fn list(&self, id: &str, before: Option<&Cursor>, limit: u32) -> Result<Page, JsValue> {
        let request = serde_json::json!({"entryId": id, "before": before, "limit": limit});
        decode(
            self.request(SocketRequest::Versions, encode(&request)?)
                .await?,
        )
    }
}

#[derive(Deserialize)]
struct Batch<T> {
    results: Vec<T>,
}

impl Restore for Session {
    // A malformed acknowledgement may follow a committed write. Transport
    // failures still propagate without resubmitting or requesting a pull.
    async fn one(&self, payload: &Payload) -> Result<Option<Confirmation>, JsValue> {
        let reply = self
            .request(SocketRequest::Restore, encode(payload)?)
            .await?;
        Ok(decode(reply).ok())
    }

    async fn batch(&self, payloads: Vec<&Payload>) -> Result<Option<Vec<Reply>>, JsValue> {
        let reply = self
            .request(SocketRequest::RestoreMany, encode(&payloads)?)
            .await?;
        Ok(decode::<Batch<Reply>>(reply)
            .ok()
            .map(|batch| batch.results))
    }

    async fn pull(&self) -> Result<(), JsValue> {
        self.store_watch.check(changed)?;
        self.run.pull_session(&self.socket, PullMode::History).await
    }

    fn sync_active(&self) -> bool {
        self.run.engine.core.schedule.borrow().active()
    }

    fn schedule_pull(&self) {
        if self.store_watch.check(changed).is_ok() {
            drop(self.run.request_pull());
        }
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

impl Trash for Session {
    async fn list_deleted(
        &self,
        before: Option<&DeletedCursor>,
        limit: u32,
    ) -> Result<DeletedPage<Deleted>, JsValue> {
        let request = serde_json::json!({"before": before, "limit": limit});
        decode(
            self.request(SocketRequest::Deleted, encode(&request)?)
                .await?,
        )
    }

    async fn purge(&self, entries: &[Entry]) -> Result<Option<Vec<PurgeReply>>, JsValue> {
        let reply = self
            .request(SocketRequest::Purge, encode(&entries)?)
            .await?;
        Ok(decode::<Batch<PurgeReply>>(reply)
            .ok()
            .map(|batch| batch.results))
    }
}

impl PreviewHost for Io {
    type Fetch = crate::blob::JsFetch;
    type Text = JsValue;

    fn fetch(&self) -> Result<Self::Fetch, JsValue> {
        self.store_watch.check(changed)?;
        let js = crate::blob::BlobFetch::from(self.host.clone());
        Ok(crate::blob::JsFetch {
            transfers: self.run.transfers.clone(),
            cipher: self.cipher()?,
            authorization: js.authorize("download")?,
            js,
        })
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
    #[wasm_bindgen(js_name=listEntryVersionsForPath,unchecked_return_type="Promise<import('./history-contracts').SyncEntryVersionsPage | null>")]
    pub fn list_versions_for_path(
        &self,
        path: JsString,
        #[wasm_bindgen(
            unchecked_param_type = "import('./history-contracts').EntryVersionPageCursor | null"
        )]
        before: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            let path = valid(&path)?;
            io.store_watch
                .during(changed, async || {
                    encode(
                        &list_versions(&io.store()?, &io, path, decode(before)?, decode(limit)?)
                            .await?,
                    )
                })
                .await
        })
    }

    #[wasm_bindgen(js_name=previewEntryVersionForPath,unchecked_return_type="import('./history-contracts').SyncEntryVersionPreview")]
    pub async fn preview_version(
        &self,
        path: JsString,
        #[wasm_bindgen(unchecked_param_type = "import('./history-contracts').EntryVersion")]
        version: JsValue,
    ) -> Result<JsValue, JsValue> {
        let path = valid(&path)?;
        let run = self.run()?;
        let io = run.history();
        io.store_watch
            .during(changed, async || {
                render(preview_version(&io.store()?, &io, path, decode(version)?).await?)
            })
            .await
    }

    #[wasm_bindgen(js_name=previewDeletedEntry,unchecked_return_type="Promise<import('./history-contracts').SyncEntryVersionPreview>")]
    pub fn preview_deleted(&self, id: String, fallback: JsString) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            let fallback = valid(&fallback)?;
            io.store_watch
                .during(changed, async || {
                    render(preview_deleted(&io, &io, &id, fallback).await?)
                })
                .await
        })
    }

    #[wasm_bindgen(js_name=listDeletedEntries,unchecked_return_type="Promise<import('./history-contracts').SyncDeletedEntriesPage>")]
    pub fn list_deleted(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "import('./history-contracts').DeletedEntryPageCursor | null"
        )]
        before: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] limit: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            let io = run.history();
            io.store_watch
                .during(changed, async || {
                    encode(&list_deleted(&io, &io, decode(before)?, decode(limit)?).await?)
                })
                .await
        })
    }

    #[wasm_bindgen(js_name=restoreEntryVersionForPath)]
    pub async fn restore_version_for_path(
        &self,
        path: JsString,
        #[wasm_bindgen(unchecked_param_type = "import('./history-contracts').EntryVersion")]
        version: JsValue,
    ) -> Result<(), JsValue> {
        let path = valid(&path)?;
        let run = self.run()?;
        let io = run.history();
        run.history_mutation(async move |_| {
            restore_version(&io.store()?, &io, &path, decode(version)?).await
        })
        .await
    }

    #[wasm_bindgen(js_name=restoreDeletedEntries,unchecked_return_type="import('./history-contracts').SyncDeletedEntriesRestoreResult")]
    pub async fn restore_deleted_entries(
        &self,
        #[wasm_bindgen(unchecked_param_type = "import('./history-contracts').RestorableEntry[]")]
        entries: JsValue,
    ) -> Result<JsValue, JsValue> {
        let run = self.run()?;
        let io = run.history();
        run.history_mutation(async move |_| {
            encode(&restore_entries(&io.store()?, &io, decode(entries)?).await?)
        })
        .await
    }

    #[wasm_bindgen(js_name=purgeDeletedEntries,unchecked_return_type="Promise<import('./history-contracts').SyncDeletedEntriesPurgeResult>")]
    pub fn purge_deleted_entries(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "import('./history-contracts').PurgeDeletedEntryPayload[]"
        )]
        entries: JsValue,
    ) -> Promise {
        self.session_promise(async move |run| {
            encode(&purge_entries(&run.history(), decode(entries)?).await?)
        })
    }
}
