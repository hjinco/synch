//! Keep large buffers and decoded text in the JS host. Rust chooses which
//! filesystem primitive to call, including when a conditional write declines.
use crate::platform::wait_held;
use crate::{
    crypto::JsBytes,
    platform::{boolean, bytes},
};
use js_sys::{Error, Function, JsString, Object, Promise, Reflect, Uint8Array};
use sync_resources::memory::Hold;
use sync_vault_io::Expected;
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
    #[wasm_bindgen(method, catch, getter, js_name = writeVerifiedBytesIfAbsent)]
    fn verified_create_method(this: &Writer) -> Result<Option<Function>, JsValue>;
    #[wasm_bindgen(method, catch, getter, js_name = writeTextIfUnchanged)]
    fn replace_method(this: &Writer) -> Result<Option<Function>, JsValue>;

    #[wasm_bindgen(method, catch, getter, js_name = replaceBinaryIfUnchanged)]
    fn binary_method(this: &Writer) -> Result<Option<Function>, JsValue>;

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

impl sync_vault_io::Writer for Writer {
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
    async fn create_verified_held(
        &self,
        path: &str,
        bytes: &JsBytes,
        sha256: &str,
        hold: Hold,
    ) -> Result<Option<bool>, JsValue> {
        let Some(create) = self.verified_create_method()? else {
            return Ok(None);
        };
        let result = create.call3(self, &path.into(), &bytes.0, &sha256.into())?;
        let value = wait_held(Ok(Promise::resolve(&result)), hold).await?;
        if value.is_undefined() {
            return Ok(None);
        }
        boolean(value).map(Some)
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
    async fn replace_binary_held(
        &self,
        path: &str,
        expected: &str,
        bytes: &JsBytes,
        operation: &str,
        source_limit: u32,
        hold: Hold,
    ) -> Result<Option<bool>, JsValue> {
        let Some(replace) = self.binary_method()? else {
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

// Exercise the host writer directly in interop tests.
#[cfg(feature = "test-support")]
#[wasm_bindgen(js_name = writeVaultBytes)]
pub async fn write(
    #[wasm_bindgen(
        unchecked_param_type = "Pick<import('../host/vault-ports').SyncVaultWriter, 'exists' | 'mkdir' | 'isProtectedVaultPath' | 'writeText' | 'writeBinary'>"
    )]
    writer: Writer,
    name: JsString,
    data: Uint8Array,
) -> Result<(), JsValue> {
    sync_vault_io::write(&writer, &crate::rules::path(&name)?, &JsBytes::new(data)).await
}
