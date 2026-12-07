use js_sys::{Error, JSON, Uint8Array};
use serde::{Serialize, de::DeserializeOwned};
use sync_runtime::pull::*;
use wasm_bindgen::prelude::*;

fn encode<T: Serialize + ?Sized>(value: &T) -> Result<JsValue, JsValue> {
    JSON::parse(&serde_json::to_string(value).map_err(|_| Error::new("Invalid pull write"))?)
}
fn decode<T: DeserializeOwned>(value: JsValue) -> Result<T, JsValue> {
    let json = if value.is_undefined() {
        "null".into()
    } else {
        String::from(JSON::stringify(&value)?)
    };
    serde_json::from_str(&json).map_err(|_| Error::new("Invalid pull data").into())
}

// The adapter owns reservations, watches, keys and payloads. Only the scoped
// text merge callback reads file bytes. Preserve original JS exceptions.
#[wasm_bindgen]
extern "C" {
    pub type Io;
    #[wasm_bindgen(method,catch,js_name=merge)]
    async fn prepare_merge(
        this: &Io,
        slot: usize,
        id: &str,
        pending: JsValue,
        base: JsValue,
        merge: &js_sys::Function,
    ) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn remember(this: &Io, clear: bool);
    #[wasm_bindgen(method)]
    fn behind(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn waiting(this: &Io, ids: Vec<String>) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn check(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn changed(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn rollback(this: &Io, event: JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn allowed(this: &Io, path: &str, deleted: bool) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn managed(this: &Io, path: &str) -> Result<bool, JsValue>;
    #[wasm_bindgen(method)]
    fn claim(this: &Io, path: &str);
    #[wasm_bindgen(method)]
    fn watch(this: &Io);
    #[wasm_bindgen(method)]
    fn dispose(this: &Io);
    #[wasm_bindgen(method)]
    fn retry(this: &Io, error: &JsValue) -> bool;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn release(this: &Io, slot: usize);
    #[wasm_bindgen(method, catch)]
    fn policy(this: &Io) -> Result<String, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn failed(this: &Io, error: &JsValue, files: JsValue) -> Result<(), JsValue>;
}

// Keep the imported method and its typed Rust implementation together.
macro_rules! methods {
    ($port:ident { $( $name:ident $(=> $js:ident)? ($($arg:ident: $ty:ty),*) -> $result:ty; )* } $($extra:item)*) => {
        #[wasm_bindgen]
        extern "C" {
            $(
                #[wasm_bindgen(method, catch $(, js_name = $js)?)]
                async fn $name(this: &Io, $($arg: JsValue),*) -> Result<JsValue, JsValue>;
            )*
        }

        impl $port for Io {
            $(
                async fn $name(&self, $($arg: $ty),*) -> Result<$result, JsValue> {
                    decode(self.$name($(encode(&$arg)?),*).await?)
                }
            )*
            $($extra)*
        }
    };
}

methods!(SelectionStore {
    markers() -> Vec<Marker>;
    excluded(path: &str) -> bool;
}
    type Error = JsValue;
    fn remember(&self, clear: bool) {
        self.remember(clear)
    }
);

methods!(Store {
    cursor() -> u64;
    checkpoint(cursor: u64) -> ();
    entry(id: &str) -> Option<Row>;
    owner(path: &str) -> Option<Row>;
    remote(id: &str) -> Option<Row>;
    remotes() -> Vec<Row>;
    local(id: &str) -> Option<Row>;
    local_at => localAt(path: &str) -> Option<Row>;
    stored(id: &str) -> Option<StoredEntry>;
    dirty(id: &str) -> Option<Pending>;
    mutations() -> Vec<Pending>;
    lookup_markers => lookupMarkers(ids: &[String]) -> Vec<Option<Marker>>;
    save_markers => saveMarkers(files: &[Marker]) -> ();
    remove_markers => removeMarkers(ids: &[String]) -> ();
    recover() -> ();
}
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
);

methods!(Listing {
    authorize() -> ();
    list(request: &Request) -> Page;
    decrypt(state: &State) -> Metadata;
    progress(progress: &Progress) -> ();
    hidden(path: &str) -> bool;
    same(a: &str, b: &str) -> bool;
}
    fn behind(&self) -> JsValue {
        self.behind()
    }
    fn waiting(&self, ids: &[String]) -> JsValue {
        self.waiting(ids.to_vec())
    }
    fn check(&self) -> Result<(), JsValue> {
        self.check()
    }
    fn changed(&self) -> Result<(), JsValue> {
        self.changed()
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), JsValue> {
        self.rollback(encode(&event)?)
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, JsValue> {
        self.allowed(path, deleted)
    }
    fn managed(&self, path: &str) -> Result<bool, JsValue> {
        self.managed(path)
    }
);

methods!(Workspace {
    pending_metadata => pendingMetadata(pending: &Pending) -> Metadata;
    exists(path: &str) -> bool;
    conflict_path => conflictPath(path: &str, collision: bool) -> String;
    estimate(sizes: &[u64], paths: &[String]) -> f64;
    reserve(slot: usize, bytes: f64) -> ();
    hash(slot: usize, path: &str) -> Option<String>;
    record(slot: usize, paths: &[String]) -> ();
    content(slot: usize, request: &Download<'_>) -> ();
    copy(slot: usize, path: &str, destination: &str) -> ();
    apply(slot: usize, application: &Application) -> AppliedFiles;
}
    async fn merge(
        &self,
        slot: usize,
        id: &str,
        pending: &Pending,
        base: &Base,
    ) -> Result<Option<Merge>, JsValue> {
        let merge = Closure::<dyn Fn(Uint8Array, Uint8Array, Uint8Array) -> JsValue>::new(
            |base: Uint8Array, local: Uint8Array, remote: Uint8Array| {
                sync_runtime::conflict::merge_bytes(
                    &base.to_vec(),
                    &local.to_vec(),
                    &remote.to_vec(),
                )
                .map(|bytes| JsValue::from(Uint8Array::from(bytes.as_slice())))
                .unwrap_or(JsValue::UNDEFINED)
            },
        );
        decode(
            self.prepare_merge(
                slot,
                id,
                encode(pending)?,
                encode(base)?,
                merge.as_ref().unchecked_ref(),
            )
            .await?,
        )
    }
    fn claim(&self, path: &str) {
        self.claim(path)
    }
    fn watch(&self) {
        self.watch()
    }
    fn dispose(&self) {
        self.dispose()
    }
    fn retry(&self, error: &JsValue) -> bool {
        self.retry(error)
    }
    fn stale(&self) -> JsValue {
        self.stale()
    }
    fn release(&self, slot: usize) {
        self.release(slot)
    }
    fn policy(&self) -> Result<String, JsValue> {
        self.policy()
    }
    fn failed(&self, error: &JsValue, files: &[FileEvent]) -> Result<(), JsValue> {
        self.failed(error, encode(files)?)
    }
);

methods!(Journal {
    restore_files => restoreFiles() -> ();
    intents() -> Vec<String>;
    replay(id: &str) -> ();
}
    type Error = JsValue;
);

#[wasm_bindgen(typescript_custom_section)]
const PULL: &str = r#"
export function pullOnce(io: import('./pull-ports').PullIO, options: import('./pull-ports').PullOptions): Promise<import('./pull-ports').PullOnceResult>;
export function recoverEntryStates(io: import('./pull-ports').PullIO, options: import('./pull-ports').PullOptions, ids: string[]): Promise<void>;
export function hasNewlyIncludedFiles(io: import('./pull-ports').SelectionIO): Promise<boolean>;
export function recoverPendingWrites(io: {restoreFiles(): Promise<void>; intents(): Promise<string[]>; replay(id: string): Promise<void>}): Promise<void>;
"#;
#[wasm_bindgen(js_name=pullOnce,skip_typescript)]
pub async fn pull_once(io: Io, options: JsValue) -> Result<JsValue, JsValue> {
    encode(&PullService::new(&io, decode(options)?).pull_once().await?)
}
#[wasm_bindgen(js_name=recoverEntryStates,skip_typescript)]
pub async fn recover(io: Io, options: JsValue, ids: Vec<String>) -> Result<(), JsValue> {
    PullService::new(&io, decode(options)?)
        .recover_entry_states(ids)
        .await
}
#[wasm_bindgen(js_name=hasNewlyIncludedFiles,skip_typescript)]
pub async fn included(io: Io) -> Result<bool, JsValue> {
    has_newly_included_files(&io).await
}
#[wasm_bindgen(js_name=recoverPendingWrites,skip_typescript)]
pub async fn replay(io: Io) -> Result<(), JsValue> {
    recover_pending_writes(&io).await
}
