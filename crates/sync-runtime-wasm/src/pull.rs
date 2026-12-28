mod content;
mod execute;

use crate::{connection::Socket, session::Run, store::Store as SyncStore};
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};
use sync_content::{Context, Metadata};
use sync_protocol::realtime::Request as SocketRequest;
use sync_runtime::{
    execution::listing::Request,
    transfer::{
        PullFiles,
        v2::{
            PullPlatform, PullWorkspace,
            pull::{FileEvent, LocalFailure, Options, Page, Rollback},
        },
    },
};
use wasm_bindgen::prelude::*;

fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid pull write"))?)
}
/// JSON would turn a non-finite size into an absent size hint.
fn check_sizes(page: &JsValue) -> Result<(), JsValue> {
    let entries = js_sys::Reflect::get(page, &"entries".into())?;
    if !js_sys::Array::is_array(&entries) {
        return Ok(());
    }
    for entry in js_sys::Array::from(&entries)
        .iter()
        .filter(JsValue::is_object)
    {
        let size = js_sys::Reflect::get(&entry, &"blobSize".into())?;
        if size.as_f64().is_some_and(|size| !size.is_finite()) {
            let id = js_sys::Reflect::get(&entry, &"entryId".into())?;
            let id = id.as_string().unwrap_or_default();
            return Err(Error::new(&format!("Entry state {id} has an invalid blob size.")).into());
        }
    }
    Ok(())
}
fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|_| Error::new("Invalid pull data").into())
}

// The adapter owns reservations, keys and payloads. Only the scoped
// text merge callback reads file bytes. Preserve original JS exceptions.
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = crate::platform::Primitives,
        extends = crate::crypto::KeySource,
        extends = execute::Host,
        extends = content::ContentHost,
        extends = crate::recovery::RecoveryHost,
        extends = crate::local::Host,
        extends = crate::blob::BlobFetch
    )]
    #[derive(Clone)]
    pub type Host;
    #[wasm_bindgen(method, getter, js_name=windowSize)]
    fn window(this: &Host) -> Option<f64>;
    #[wasm_bindgen(method)]
    fn rejection(this: &Host, code: &str, message: &str) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Host, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn rollback(this: &Host, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name=changedPaths)]
    fn changed_paths(this: &Host, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Host) -> JsValue;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn policy(this: &Host) -> Result<Option<String>, JsValue>;

}

pub(crate) struct Session {
    files: crate::transfer::callbacks::FileCallbacks,
    host: Host,
    cipher: crate::crypto::OperationCipher,
    socket: Socket,
}
pub(crate) type Io = PullWorkspace<Session>;
impl Session {
    fn cipher(&self) -> Result<crate::crypto::SyncCipher, JsValue> {
        self.cipher.get(|| crate::crypto::open_cipher(&self.host))
    }
}
impl Run {
    pub(crate) fn open_pull(
        &self,
        store: SyncStore,
        policy: crate::rules::Policy,
        socket: &Socket,
        activity: u64,
    ) -> (Io, Options) {
        Io::open(
            Session {
                files: self.files.clone(),
                host: self.vault.clone().into(),
                cipher: Default::default(),
                socket: socket.clone(),
            },
            store,
            policy,
            activity,
        )
    }
}
impl PullPlatform for Session {
    type Error = JsValue;
    type Run = Run;
    type Store = SyncStore;
    type Content = content::JsHost;
    type Target = execute::Io;
    fn socket(&self) -> &Socket {
        &self.socket
    }
    fn options(&self) -> Options {
        Options {
            capture_replacements: self.host.capture_replacements(),
            ..Options::new(
                self.host.atomic_writes(),
                self.host.check_hidden(),
                self.host.concurrency(),
                self.host.window(),
            )
        }
    }
    async fn authorize(&self) -> Result<String, JsValue> {
        let blobs: &crate::blob::BlobFetch = self.host.as_ref();
        blobs.vault_id("download").await
    }
    async fn metadata(&self, envelope: &str, context: &Context<'_>) -> Result<Metadata, JsValue> {
        self.cipher()?.open(envelope, context).await
    }
    fn content(&self, files: &PullFiles<Run>, vault: String) -> Result<Self::Content, JsValue> {
        content::open(
            self.host.clone().into(),
            self.cipher()?,
            files.store.clone(),
            vault,
            files.policy.clone(),
            &self.socket,
        )
    }
    async fn recover(
        &self,
        files: &PullFiles<Run>,
        state: &sync_runtime::execution::coordinator::Coordinator,
    ) -> Result<(), JsValue> {
        files
            .policy
            .host
            .live
            .replay_writes(
                &files.policy,
                crate::recovery::RecoveryHost::from(self.host.clone()),
                files.store.clone(),
                state.clone(),
            )
            .await
    }
    fn local_events(
        &self,
        files: &PullFiles<Run>,
    ) -> Result<impl sync_runtime::local::events::Events<Error = JsValue>, JsValue> {
        Ok(crate::local::Io::with_cipher(
            self.host.clone().into(),
            files.store.clone(),
            self.cipher()?,
            &files.policy.host.live.budget,
        ))
    }
    fn target(&self, files: &PullFiles<Run>, content: content::Content) -> Self::Target {
        execute::Io {
            store: files.store.clone(),
            policy: files.policy.clone(),
            host: self.host.clone().into(),
            content,
        }
    }
    fn queued(&self, run: &Run) -> Result<(), JsValue> {
        run.notify_local()
    }
    fn conflict_policy(&self) -> Result<Option<String>, JsValue> {
        self.host.policy()
    }
    async fn list(&self, request: &Request) -> Result<Page, JsValue> {
        let page = self
            .socket
            .request(SocketRequest::States, encode(request)?)
            .await?;
        check_sizes(&page)?;
        decode(page)
    }
    fn behind(&self) -> JsValue {
        self.host.rejection(
            sync_protocol::realtime::CURSOR_AHEAD,
            "Recovery snapshot is behind this device's sync history.",
        )
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.host.waiting(ids.to_vec())
    }
    async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        self.host.hidden(path).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        self.host.same(a, b).await
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), JsValue> {
        self.host.rollback(encode(&event)?)
    }
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        self.host.exists(path).await
    }
    fn local_time(&self) -> Result<sync_rules::LocalTime, JsValue> {
        crate::rules::local_time(self.host.now())
    }
    fn utc_time(timestamp: f64) -> Result<sync_rules::LocalTime, JsValue> {
        crate::rules::utc_time(timestamp)
    }
    fn local_failure(&self, run: &Run, error: &JsValue) -> LocalFailure {
        let files: &crate::platform::VaultFiles = run.vault.as_ref();
        if files.is_snapshot_mismatch(error) {
            run.defer_snapshot(error);
            LocalFailure::Snapshot
        } else if crate::recovery::RecoveryHost::is_changed(self.host.as_ref(), error) {
            LocalFailure::FilesChanged
        } else if run.io.is_stale_local(error) {
            LocalFailure::Stale
        } else {
            LocalFailure::Other
        }
    }
    fn stale(&self) -> JsValue {
        self.host.stale()
    }
    fn changed_paths(&self, error: &JsValue) -> Result<Vec<String>, JsValue> {
        decode(self.host.changed_paths(error)?)
    }
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), JsValue> {
        self.files.event(
            sync_resources::transfer::Direction::Download,
            file.operation,
            &file.path,
            sync_runtime::transfer::events::FileStatus::FileSyncFailed { reason },
        )
    }
}
