//! Shared JavaScript file, byte reservation and transfer primitives.
use crate::{crypto::JsBytes, memory::ContentReservation};
use js_sys::{Error, Promise, Reflect, Uint8Array};
use wasm_bindgen::{JsCast, prelude::*};
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    // One host object. Each Rust operation borrows only the primitives it uses.
    // wasm-bindgen extends provides typed views without JS wrappers or copies.
    #[wasm_bindgen(
        extends = Primitives,
        extends = crate::local::Host,
        extends = crate::pull::Host,
        extends = crate::push::PushHost,
        extends = crate::operations::Scan,
        extends = crate::config::Io,
        extends = crate::history::Host,
        extends = crate::recovery::RecoveryHost,
        typescript_type = "import('./host/vault').VaultPlatform"
    )]
    #[derive(Clone)]
    pub type Vault;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn vault(this: &crate::connection::Io) -> Vault;

    // All operation views share these imports on the same vault object.
    #[derive(Clone)]
    pub type Primitives;
    #[wasm_bindgen(method, catch, js_name=hidden)]
    async fn js_hidden(this: &Primitives, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=same)]
    async fn js_same(this: &Primitives, a: &str, b: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=exists)]
    async fn js_exists(this: &Primitives, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch, js_name=remove)]
    async fn js_remove(this: &Primitives, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn uuid(this: &Primitives) -> Result<String, JsValue>;
    #[wasm_bindgen(method)]
    pub(crate) fn now(this: &Primitives) -> f64;
    #[wasm_bindgen(method, getter, js_name=checkHidden)]
    pub(crate) fn check_hidden(this: &Primitives) -> bool;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn aliases(this: &Primitives) -> bool;
    #[wasm_bindgen(method, getter)]
    pub(crate) fn concurrency(this: &Primitives) -> Option<f64>;
    #[wasm_bindgen(method, getter, js_name=atomicWrites)]
    pub(crate) fn atomic_writes(this: &Primitives) -> bool;

    #[derive(Clone)]
    pub type FileEvents;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn started(this: &FileEvents, op: JsValue, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn failed(
        this: &FileEvents,
        op: JsValue,
        path: &str,
        reason: &str,
    ) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn completed(
        this: &FileEvents,
        op: JsValue,
        path: &str,
        revision: f64,
    ) -> Result<(), JsValue>;

    #[derive(Clone)]
    pub type NativeSource;
    #[wasm_bindgen(extends = NativeSource)]
    #[derive(Clone)]
    pub type Files;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn read(this: &Files, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn hash(this: &Files, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(extends = Files)]
    #[derive(Clone)]
    pub type VaultFiles;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn size(this: &VaultFiles, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn native(this: &NativeSource) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = hashStream)]
    fn hash_stream(
        this: &NativeSource,
        native: &JsValue,
        path: &str,
        size: f64,
    ) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn comparable(
        this: &VaultFiles,
        text: &Uint8Array,
        path: &str,
    ) -> Result<bool, JsValue>;
    #[wasm_bindgen(typescript_type = "import('./diagnostics/types').TransferLog")]
    #[derive(Clone)]
    pub type Transfer;
    #[wasm_bindgen(method, catch)]
    pub(crate) fn start(this: &Transfer, stage: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method)]
    pub(crate) fn end(this: &Transfer, stage: &str, ok: bool);
    #[wasm_bindgen(method, js_name = observeFileSize)]
    pub(crate) fn observe_file_size(this: &Transfer, bytes: f64);
}

pub(crate) fn boolean(value: JsValue) -> Result<bool, JsValue> {
    value
        .as_bool()
        .ok_or_else(|| Error::new("Expected a boolean from the vault").into())
}

impl Primitives {
    pub(crate) async fn hidden(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.js_hidden(path).await?)
    }
    pub(crate) async fn same(&self, a: &str, b: &str) -> Result<bool, JsValue> {
        boolean(self.js_same(a, b).await?)
    }
    pub(crate) async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.js_exists(path).await?)
    }
    pub(crate) async fn remove(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.js_remove(path).await?)
    }
}

pub(crate) async fn wait(promise: Result<Promise, JsValue>) -> Result<JsValue, JsValue> {
    JsFuture::from(promise?).await
}

pub(crate) fn bytes(value: JsValue) -> Result<JsBytes, JsValue> {
    value
        .dyn_into::<Uint8Array>()
        .map(JsBytes)
        .map_err(|_| Error::new("Expected file bytes").into())
}

pub(crate) fn get(value: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(value, &key.into())
}

pub(crate) fn hashed(result: JsValue) -> Result<(String, JsBytes), JsValue> {
    let hash = get(&result, "hash")?
        .as_string()
        .ok_or_else(|| Error::new("Expected a content hash"))?;
    Ok((hash, bytes(get(&result, "bytes")?)?))
}

#[derive(Clone)]
pub struct Platform<J, T = ()> {
    pub(crate) js: J,
    pub(crate) cipher: crate::crypto::SyncCipher,
    pub(crate) context: T,
}

impl<J: AsRef<Files>, T> sync_platform::Content for Platform<J, T> {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Reservation = ContentReservation;
    type Transfer = JsValue;
    fn retain(&self, reservation: &ContentReservation, bytes: f64) -> Result<(), JsValue> {
        reservation.retain(bytes)
    }
    fn release(&self, reservation: &ContentReservation) {
        reservation.release()
    }
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        bytes(wait(self.js.as_ref().read(path)).await?)
    }
    async fn hash(&self, input: JsBytes) -> Result<(String, JsBytes), JsValue> {
        hashed(wait(self.js.as_ref().hash(&input.0)).await?)
    }
    async fn begin(&self, transfer: &JsValue, stage: &str) -> Result<(), JsValue> {
        if transfer.is_undefined() {
            return Ok(());
        }
        wait(transfer.unchecked_ref::<Transfer>().start(stage))
            .await
            .map(drop)
    }
    fn end(&self, transfer: &JsValue, stage: &str, ok: bool) {
        if !transfer.is_undefined() {
            transfer.unchecked_ref::<Transfer>().end(stage, ok)
        }
    }
}

impl NativeSource {
    pub(crate) async fn stream_hash(
        &self,
        native: &JsValue,
        path: &str,
        size: f64,
    ) -> Result<String, JsValue> {
        wait(self.hash_stream(native, path, size))
            .await?
            .as_string()
            .ok_or_else(|| Error::new("Expected a file hash").into())
    }

    pub(crate) async fn reader(&self, size: f64) -> Result<Option<JsValue>, JsValue> {
        if !sync_runtime::memory::should_stream(size) {
            return Ok(None);
        }
        let reader = wait(self.native()).await?;
        Ok((!reader.is_undefined()).then_some(reader))
    }
}

impl<J: std::ops::Deref<Target = VaultFiles> + AsRef<Files> + AsRef<Primitives>, T>
    sync_platform::VaultContent for Platform<J, T>
{
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        Primitives::exists(self.js.as_ref(), path).await
    }
    async fn size(&self, path: &str) -> Result<f64, JsValue> {
        wait(self.js.size(path))
            .await?
            .as_f64()
            .ok_or_else(|| Error::new("Expected a file size").into())
    }
    async fn hash_file(
        &self,
        path: &str,
        size: f64,
        reservation: &ContentReservation,
    ) -> Result<String, JsValue> {
        use sync_platform::Content;
        let Some(native) = self.js.reader(size).await? else {
            let bytes = self.read_for_merge(path, size, reservation).await?;
            return self.hash(bytes).await.map(|(hash, _)| hash);
        };
        reservation.retain(sync_runtime::memory::FILE_CHUNK_BYTES.into())?;
        self.js.stream_hash(&native, path, size).await
    }
    fn comparable(&self, text: &JsBytes, path: &str) -> Result<bool, JsValue> {
        self.js.comparable(&text.0, path)
    }
}
