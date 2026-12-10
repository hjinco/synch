use crate::scheduler::Run;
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
    #[wasm_bindgen(method, catch)]
    pub(super) fn deleted(this: &Scan, paths: Vec<String>) -> Result<(), JsValue>;
}

impl Scan {
    pub(super) async fn run(
        &self,
        runtime: &Run,
    ) -> Result<sync_runtime::reconcile::Summary, JsValue> {
        runtime
            .engine
            .scan(
                runtime,
                |store, policy| {
                    let cipher = crate::crypto::open_cipher(self)?;
                    let options = sync_runtime::reconcile::Options::new(
                        self.lookup(),
                        self.aliases(),
                        self.check_hidden(),
                        self.workers(),
                    );
                    Ok((options, async move || {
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
                    }))
                },
                |error| runtime.io.is_stale_local(error),
            )
            .await
    }
}
