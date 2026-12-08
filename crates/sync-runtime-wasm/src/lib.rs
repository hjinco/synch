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

mod blob;
mod config;
mod connection;
mod coordinator;
mod crypto;
mod diagnostics;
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
