use crate::rules::path as valid;
use crate::{
    connection::{Io as Connection, Socket},
    crypto::SyncCipher,
    local::{decode, encode},
    operations::SyncRuntime,
    scheduler::Run,
};
use js_sys::{Error, JsString, Promise, Reflect, Uint8Array};
use serde::{Deserialize, Serialize};
use sync_runtime::{history::*, mutation::Context, operations::PullMode};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(extends = crate::crypto::KeySource, typescript_type = "import('./scheduler/connection').HistoryIO")]
    pub type Host;
    #[wasm_bindgen(method, getter, js_name=history)]
    fn history_host(this: &Connection) -> Host;
    #[wasm_bindgen(method, getter)]
    fn blobs(this: &Host) -> crate::blob::BlobFetch;
    #[wasm_bindgen(method, catch)]
    fn text(this: &Host, bytes: &Uint8Array) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(js_name=String,catch)]
    fn describe(error: JsValue) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch, js_name=listEntryVersions)]
    async fn versions(this: &Socket, request: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=listDeletedEntries)]
    async fn deleted_page(this: &Socket, request: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=restoreEntryVersion)]
    async fn one(this: &Socket, payload: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=restoreEntryVersions)]
    async fn batch(this: &Socket, payload: JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=purgeDeletedEntries)]
    async fn purge(this: &Socket, payload: JsValue) -> Result<JsValue, JsValue>;
}

pub(crate) struct Io {
    host: Host,
    cipher: crate::crypto::OperationCipher,
}

impl Connection {
    pub(crate) fn history(&self) -> Io {
        Io {
            host: self.history_host(),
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
    fn store(&self, run: &Run) -> Result<store::Store, JsValue> {
        Ok(store::Store {
            tables: run.store()?.into(),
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
}

impl Sessions for Run {
    type Error = JsValue;
    type Session = Session;

    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Session) -> Result<T, JsValue>,
    ) -> Result<T, JsValue> {
        self.session(true, async |socket| {
            work(Session {
                run: self.clone(),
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
        decode(self.socket.versions(encode(&request)?).await?)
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
        let reply = self.socket.one(encode(payload)?).await?;
        Ok(decode(reply).ok())
    }

    async fn batch(&self, payloads: Vec<&Payload>) -> Result<Option<Vec<Reply>>, JsValue> {
        let reply = self.socket.batch(encode(&payloads)?).await?;
        Ok(decode::<Batch<Reply>>(reply)
            .ok()
            .map(|batch| batch.results))
    }

    async fn pull(&self) -> Result<(), JsValue> {
        self.run.pull_session(&self.socket, PullMode::History).await
    }

    async fn recover(&self) -> Result<(), JsValue> {
        if self.run.engine.core.schedule.borrow().active() {
            // The scheduled pull may itself need the local queue held by this restore.
            drop(self.run.request_pull());
            Ok(())
        } else {
            // The isolated socket closes as soon as this operation returns.
            self.pull().await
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

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedCursor {
    deleted_at: f64,
    entry_id: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DeletedPage<T> {
    entries: Vec<T>,
    has_more: bool,
    next_before: Option<DeletedCursor>,
}

async fn render(io: &Io, plan: Preview) -> Result<JsValue, JsValue> {
    let Preview::Download {
        path,
        reason,
        captured_at,
        blob_id,
        hash,
    } = plan
    else {
        return encode(&plan);
    };
    let js = io.host.blobs();
    let fetch = crate::blob::JsFetch {
        cipher: io.cipher()?,
        authorization: js.authorize()?,
        js,
    };
    let mismatch = "Version preview hash does not match metadata.";
    let bytes = sync_runtime::blob::download(&fetch, &blob_id, hash.as_deref(), mismatch, false)
        .await?
        .bytes
        .0;
    // Only the signature crosses into WASM. Keep the verified buffer in JS.
    let result =
        encode(&serde_json::json!({"path": path, "reason": reason, "capturedAt": captured_at}))?;
    let set = |key: &str, value: &JsValue| Reflect::set(&result, &key.into(), value);
    if let Some(mime) = image_type(&bytes.subarray(0, 12).to_vec()) {
        set("status", &"image".into())?;
        set("mimeType", &mime.into())?;
        set("bytes", &bytes)?;
    } else {
        let text = io.host.text(&bytes)?;
        if text.is_null() {
            set("status", &"unavailable".into())?;
            set("message", &"This version is not a UTF-8 text file.".into())?;
        } else {
            set("status", &"text".into())?;
            set("text", &text)?;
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
            let io = run.io.history();
            let path = valid(&path)?;
            encode(
                &list_versions(
                    &io.store(&run)?,
                    &run,
                    path,
                    decode(before)?,
                    decode(limit)?,
                )
                .await?,
            )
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
        let io = run.io.history();
        let entry = active(io.store(&run)?.entry(&path).await?).map_err(Error::new)?;
        render(
            &io,
            preview(&io, &entry.entry_id, Some(decode(version)?), path).await?,
        )
        .await
    }

    #[wasm_bindgen(js_name=previewDeletedEntry,unchecked_return_type="Promise<import('./history-contracts').SyncEntryVersionPreview>")]
    pub fn preview_deleted(&self, id: String, fallback: JsString) -> Promise {
        self.session_promise(async move |run| {
            let io = run.io.history();
            let fallback = valid(&fallback)?;
            let version = run
                .with_session(async |session| latest(&session, &id).await)
                .await?;
            render(&io, preview(&io, &id, version, fallback).await?).await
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
            let io = run.io.history();
            run.session(true, async |socket| {
                let request = serde_json::json!({"before": decode::<Option<DeletedCursor>>(before)?, "limit": decode::<u32>(limit)?});
                let page: DeletedPage<Deleted> = decode(socket.deleted_page(encode(&request)?).await?)?;
                encode(&DeletedPage {
                    entries: deleted(&io, page.entries).await?,
                    has_more: page.has_more,
                    next_before: page.next_before,
                })
            }).await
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
        let io = run.io.history();
        run.clone()
            .history_mutation(async || {
                restore_version(&io.store(&run)?, &run, &path, decode(version)?).await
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
        let io = run.io.history();
        run.clone()
            .history_mutation(async || {
                encode(&restore_entries(&io.store(&run)?, &run, decode(entries)?).await?)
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
            run.session(true, async |socket| {
                let requested = decode::<Vec<Entry>>(entries.clone())?;
                let reply = socket.purge(entries).await?;
                let replies = decode::<Batch<PurgeReply>>(reply)
                    .ok()
                    .map(|batch| batch.results);
                encode(&purged(&requested, replies).map_err(Error::new)?)
            })
            .await
        })
    }
}
