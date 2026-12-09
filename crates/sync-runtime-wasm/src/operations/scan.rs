use crate::scheduler::Run;
use sync_runtime::{coordinator::Coordinator, operations::Runtime};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(
        extends = crate::platform::Primitives,
        extends = crate::crypto::KeySource,
        extends = crate::local::Host
    )]
    #[derive(Clone)]
    pub type Scan;
    #[wasm_bindgen(method, getter)]
    fn lookup(this: &Scan) -> bool;
    #[wasm_bindgen(method, getter, js_name=hashConcurrency)]
    fn workers(this: &Scan) -> Option<f64>;
    #[wasm_bindgen(method, catch)]
    async fn list(this: &Scan) -> Result<crate::local::Listing, JsValue>;
    #[wasm_bindgen(method, js_name=retry)]
    fn stale(this: &Scan, error: &JsValue) -> bool;
    #[wasm_bindgen(method, catch)]
    pub(super) fn deleted(this: &Scan, paths: Vec<String>) -> Result<(), JsValue>;
}

impl Scan {
    pub(super) async fn run(
        &self,
        runtime: &Run,
        state: &Coordinator,
    ) -> Result<sync_runtime::reconcile::Summary, JsValue> {
        let store = runtime.store()?;
        let policy = crate::rules::Policy::new(runtime, store.deferred_files().is_some());
        let cipher = crate::crypto::open_cipher(self)?;
        runtime
            .engine
            .core
            .reconcile(
                state,
                sync_runtime::reconcile::Options::new(
                    self.lookup(),
                    self.aliases(),
                    self.check_hidden(),
                    self.workers(),
                ),
                || runtime.changed(),
                || runtime.store_changed("local work"),
                async || {
                    let listing = self.list().await?;
                    Ok(crate::local::Io::with_cipher(
                        self.clone().into(),
                        store.clone().into(),
                        cipher.clone(),
                        &runtime.budget,
                    )
                    .with_source(crate::local::ScanSource {
                        listing,
                        policy: policy.clone(),
                    }))
                },
                |error| self.stale(error),
            )
            .await
    }
}
