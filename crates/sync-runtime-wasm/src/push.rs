mod acceptance;
mod blocked;
use js_sys::{Error, JSON, Reflect};
use serde::{Serialize, de::DeserializeOwned};

mod service;
pub(crate) use service::PushWork;
mod storage;
use wasm_bindgen::prelude::*;

fn decode<T: DeserializeOwned>(value: &JsValue) -> Result<T, JsValue> {
    let json: String = JSON::stringify(value)?.into();
    serde_json::from_str(&json).map_err(|_| Error::new("Invalid push entry data").into())
}

fn encode(value: &impl Serialize) -> Result<JsValue, JsValue> {
    let json = serde_json::to_string(value).map_err(|_| Error::new("Invalid push write"))?;
    JSON::parse(&json)
}

fn get(row: &JsValue, key: &str) -> Result<JsValue, JsValue> {
    Reflect::get(row, &key.into())
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        typescript_type = "Pick<import('../crypto/crypto').SyncCryptoContext, 'decryptMetadata'>"
    )]
    pub type Reader;
    #[wasm_bindgen(method,catch,js_name=decryptMetadata)]
    async fn decrypt(this: &Reader, ciphertext: &str, context: JsValue)
    -> Result<JsValue, JsValue>;
}
