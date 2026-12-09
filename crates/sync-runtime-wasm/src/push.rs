mod acceptance;
mod blocked;
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};

mod files;
mod service;
mod upload;
pub(crate) use service::Io as PushHost;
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
