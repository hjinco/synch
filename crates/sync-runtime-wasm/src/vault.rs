//! Keep large buffers and decoded text in the JS host. Rust chooses which
//! filesystem primitive to call, including when a conditional write declines.
use crate::platform::wait_held;
use crate::{
    crypto::JsBytes,
    platform::{boolean, bytes},
    rules::path,
};
use js_sys::{Error, Function, JsString, Object, Promise, Reflect, Uint8Array};
use sync_resources::memory::Hold;
use sync_runtime::vault::{self, Expected};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../host/vault-ports').SyncVaultAccess")]
    pub type Writer;
    #[wasm_bindgen(method, catch, getter, js_name = isProtectedVaultPath)]
    fn protection(this: &Writer) -> Result<Option<Function>, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn exists(this: &Writer, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn mkdir(this: &Writer, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, js_name = readBytes)]
    fn read(this: &Writer, path: &str) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeBinary)]
    fn binary(this: &Writer, path: &str, bytes: &Uint8Array) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch, js_name = writeText)]
    fn text(this: &Writer, path: &str, text: &JsString) -> Result<Promise, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn rename(this: &Writer, from: &str, to: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn remove(this: &Writer, path: &str) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch, getter, js_name = writeBytesIfAbsent)]
    fn create_method(this: &Writer) -> Result<Option<Function>, JsValue>;
    #[wasm_bindgen(method, catch, getter, js_name = writeTextIfUnchanged)]
    fn replace_method(this: &Writer) -> Result<Option<Function>, JsValue>;

    #[wasm_bindgen(method, catch, getter, js_name = replaceConfigIfUnchanged)]
    fn config_method(this: &Writer) -> Result<Option<Function>, JsValue>;

    type TextDecoder;
    #[wasm_bindgen(constructor, catch)]
    fn new(label: &str, options: &Object) -> Result<TextDecoder, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn decode(this: &TextDecoder, bytes: &Uint8Array) -> Result<JsString, JsValue>;
}

pub(crate) fn decode_utf8(bytes: &JsBytes) -> Result<JsString, JsValue> {
    let options = Object::new();
    Reflect::set(&options, &"fatal".into(), &JsValue::TRUE)?;
    Reflect::set(&options, &"ignoreBOM".into(), &JsValue::TRUE)?;
    TextDecoder::new("utf-8", &options)?.decode(&bytes.0)
}

impl vault::Writer for Writer {
    type Error = JsValue;
    type Bytes = JsBytes;
    type Text = JsString;
    fn invalid(message: &str) -> JsValue {
        Error::new(message).into()
    }
    fn protected(&self, path: &str) -> Result<bool, JsValue> {
        let Some(check) = self.protection()? else {
            return Ok(false);
        };
        Ok(check.call1(self, &path.into())?.is_truthy())
    }
    fn decode(bytes: &JsBytes) -> Option<JsString> {
        decode_utf8(bytes).ok()
    }
    async fn exists(&self, path: &str) -> Result<bool, JsValue> {
        boolean(self.exists(path).await?)
    }
    async fn mkdir(&self, path: &str) -> Result<(), JsValue> {
        self.mkdir(path).await
    }
    async fn read(&self, path: &str) -> Result<JsBytes, JsValue> {
        bytes(wait_held(self.read(path), Hold::current()).await?)
    }
    async fn binary(&self, path: &str, bytes: &JsBytes) -> Result<(), JsValue> {
        wait_held(self.binary(path, &bytes.0), Hold::current())
            .await
            .map(drop)
    }
    async fn text(&self, path: &str, text: &JsString) -> Result<(), JsValue> {
        wait_held(self.text(path, text), Hold::current())
            .await
            .map(drop)
    }
    async fn rename(&self, from: &str, to: &str) -> Result<(), JsValue> {
        self.rename(from, to).await
    }
    async fn remove(&self, path: &str) -> Result<(), JsValue> {
        self.remove(path).await
    }
    async fn create(
        &self,
        path: &str,
        bytes: &JsBytes,
        operation: &str,
    ) -> Result<Option<bool>, JsValue> {
        self.create_held(path, bytes, operation, Hold::current())
            .await
    }
    async fn create_held(
        &self,
        path: &str,
        bytes: &JsBytes,
        operation: &str,
        hold: Hold,
    ) -> Result<Option<bool>, JsValue> {
        let Some(create) = self.create_method()? else {
            return Ok(None);
        };
        let result = create.call3(self, &path.into(), &bytes.0, &operation.into())?;
        boolean(wait_held(Ok(Promise::resolve(&result)), hold).await?).map(Some)
    }
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, JsBytes, JsString>,
        text: &JsString,
    ) -> Result<Option<bool>, JsValue> {
        self.replace_held(path, expected, text, Hold::current())
            .await
    }
    async fn replace_config_held(
        &self,
        path: &str,
        expected: &str,
        bytes: &JsBytes,
        operation: &str,
        source_limit: u32,
        hold: Hold,
    ) -> Result<Option<bool>, JsValue> {
        let Some(replace) = self.config_method()? else {
            return Ok(None);
        };
        let args = js_sys::Array::new();
        args.push(&path.into());
        args.push(&expected.into());
        args.push(&bytes.0);
        args.push(&operation.into());
        args.push(&source_limit.into());
        let result = replace.apply(self, &args)?;
        boolean(wait_held(Ok(Promise::resolve(&result)), hold).await?).map(Some)
    }
    async fn replace_held(
        &self,
        path: &str,
        expected: &Expected<'_, JsBytes, JsString>,
        text: &JsString,
        hold: Hold,
    ) -> Result<Option<bool>, JsValue> {
        let Some(replace) = self.replace_method()? else {
            return Ok(None);
        };
        let expected: &JsValue = match expected {
            Expected::Bytes(b) => &b.0,
            Expected::Text(s) => s,
        };
        let result = replace.call3(self, &path.into(), expected, text)?;
        boolean(wait_held(Ok(Promise::resolve(&result)), hold).await?).map(Some)
    }
}

// Standalone helpers exposed by @synch/sync-runtime/vault. Runtime operations
// call the same core functions directly without a round trip through JS.
#[wasm_bindgen(js_name = writeVaultBytes)]
pub async fn write(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'mkdir' | 'isProtectedVaultPath' | 'writeText' | 'writeBinary'>"
    )]
    writer: Writer,
    name: JsString,
    data: Uint8Array,
) -> Result<(), JsValue> {
    vault::write(&writer, &path(&name)?, &JsBytes(data)).await
}
#[wasm_bindgen(js_name = writeVaultBinary)]
pub async fn binary(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'mkdir' | 'isProtectedVaultPath' | 'writeBinary'>"
    )]
    writer: Writer,
    name: JsString,
    data: Uint8Array,
) -> Result<(), JsValue> {
    vault::binary(&writer, &path(&name)?, &JsBytes(data)).await
}
#[wasm_bindgen(js_name = writeVaultBinaryIfAbsent)]
pub async fn create(
    writer: Writer,
    name: JsString,
    data: Uint8Array,
    id: String,
) -> Result<bool, JsValue> {
    vault::create(&writer, &path(&name)?, &JsBytes(data), &id).await
}
#[wasm_bindgen(js_name = replaceVaultTextIfUnchanged)]
pub async fn replace(
    writer: Writer,
    name: JsString,
    #[wasm_bindgen(unchecked_param_type = "string | Uint8Array")] expected: JsValue,
    data: Uint8Array,
) -> Result<bool, JsValue> {
    let name = path(&name)?;
    let data = JsBytes(data);
    if let Some(text) = expected.dyn_ref::<JsString>() {
        vault::replace(&writer, &name, Expected::Text(text), &data).await
    } else {
        vault::replace(&writer, &name, Expected::Bytes(&bytes(expected)?), &data).await
    }
}
#[wasm_bindgen(js_name = renameVaultPath)]
pub async fn rename(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'mkdir' | 'isProtectedVaultPath' | 'rename'>"
    )]
    writer: Writer,
    from: JsString,
    to: JsString,
) -> Result<(), JsValue> {
    vault::rename(&writer, &path(&from)?, &path(&to)?).await
}
#[wasm_bindgen(js_name = removeVaultPathIfExists)]
pub async fn remove(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'remove' | 'isProtectedVaultPath'>"
    )]
    writer: Writer,
    name: Option<JsString>,
) -> Result<bool, JsValue> {
    let Some(name) = name else { return Ok(false) };
    vault::remove(&writer, &path(&name)?).await
}
#[wasm_bindgen(js_name = assertWritableVaultPath)]
pub fn writable(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'isProtectedVaultPath'>"
    )]
    writer: &Writer,
    name: &JsString,
) -> Result<(), JsValue> {
    vault::writable(writer, &path(name)?)
}
#[wasm_bindgen(js_name = ensureParentDirectories)]
pub async fn parents(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'mkdir'>"
    )]
    writer: Writer,
    name: JsString,
) -> Result<(), JsValue> {
    vault::parents(&writer, &path(&name)?).await
}
