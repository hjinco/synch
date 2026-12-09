// Keep the imported method and its typed Rust implementation together.
macro_rules! methods {
    ($($body:tt)*) => { host_methods!(Io, std::convert::identity, $($body)*); };
}

// A port that keeps per-operation state can wrap its imported host.
macro_rules! host_methods {
    ($host:ident, $access:path, $port:ident { $( $name:ident $(=> $js:ident)? ($($arg:ident: $ty:ty),*) -> $result:ty; )* } $($extra:item)*) => {
        #[wasm_bindgen]
        extern "C" {
            $(
                #[wasm_bindgen(method, catch $(, js_name = $js)?)]
                fn $name(this: &$host, $($arg: JsValue),*) -> Result<js_sys::Promise, JsValue>;
            )*
        }

        impl $port for Io {
            $(
                async fn $name(&self, $($arg: $ty),*) -> Result<$result, JsValue> {
                    let promise = $access(self).$name($(encode(&$arg)?),*)?;
                    decode(wasm_bindgen_futures::JsFuture::from(promise).await?)
                }
            )*
            $($extra)*
        }
    };
}

#[macro_use]
mod platform;
mod app;
mod blob;
mod config;
mod connection;
mod coordinator;
mod crypto;
mod diagnostics;
mod history;
mod lifecycle;
mod local;
mod memory;
mod operations;
mod pull;
mod push;
mod realtime;
mod recovery;
mod rules;
mod scheduler;
mod store;
#[cfg(feature = "adapter-tests")]
mod testing;
mod transfer;
