// Keep the imported method and its typed Rust implementation together.
macro_rules! methods {
    ($port:ident { $( $name:ident $(=> $js:ident)? ($($arg:ident: $ty:ty),*) -> $result:ty; )* } $($extra:item)*) => {
        #[wasm_bindgen]
        extern "C" {
            $(
                #[wasm_bindgen(method, catch $(, js_name = $js)?)]
                fn $name(this: &Io, $($arg: JsValue),*) -> Result<js_sys::Promise, JsValue>;
            )*
        }

        impl $port for Io {
            $(
                async fn $name(&self, $($arg: $ty),*) -> Result<$result, JsValue> {
                    let promise = self.$name($(encode(&$arg)?),*)?;
                    decode(wasm_bindgen_futures::JsFuture::from(promise).await?)
                }
            )*
            $($extra)*
        }
    };
}

mod config;
mod connection;
mod coordinator;
mod crypto;
mod history;
mod lifecycle;
mod local;
mod operations;
mod pull;
mod push;
mod realtime;
mod recovery;
mod rules;
mod scheduler;
mod store;
mod transfer;

use serde::{Serialize, de::DeserializeOwned};

use wasm_bindgen::prelude::*;

// One round trip per snapshot. Keep JSON and JS errors at the Wasm boundary.
fn plan<I: DeserializeOwned, O: Serialize>(
    input: &str,
    decide: impl FnOnce(I) -> O,
) -> Result<String, JsError> {
    Ok(serde_json::to_string(&decide(serde_json::from_str(
        input,
    )?))?)
}
