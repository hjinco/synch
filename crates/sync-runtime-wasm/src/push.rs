mod acceptance;
mod blocked;
pub(crate) use blocked::unblock;
use js_sys::{Error, JSON};
use serde::{Serialize, de::DeserializeOwned};

mod files;
mod service;
mod upload;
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

/// A non-negative integer that a JavaScript number holds exactly, such as a
/// stored cursor or a server size limit.
fn exact(value: &JsValue) -> Result<u64, JsValue> {
    value
        .as_f64()
        .filter(|n| n.fract() == 0.0 && (0.0..=sync_runtime::MAX_SAFE_INTEGER as f64).contains(n))
        .map(|n| n as u64)
        .ok_or_else(|| Error::new("Invalid unsigned integer from the host").into())
}
