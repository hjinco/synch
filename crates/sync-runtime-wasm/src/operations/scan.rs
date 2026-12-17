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

impl sync_runtime::operations::ScanHost for Run {
    type Listing = crate::local::Io<crate::local::Listing>;
    fn prepare_listing(
        &self,
        store: super::Store,
    ) -> Result<
        (
            sync_runtime::reconcile::Options,
            impl AsyncFn() -> Result<Self::Listing, JsValue>,
        ),
        JsValue,
    > {
        let scan = Scan::from(self.vault.clone());
        let cipher = crate::crypto::open_cipher(&scan)?;
        let options = sync_runtime::reconcile::Options::new(
            scan.lookup(),
            scan.aliases(),
            scan.check_hidden(),
            scan.workers(),
        );
        Ok((options, async move || {
            let listing = scan.list().await?;
            Ok(crate::local::Io::with_cipher(
                scan.clone().into(),
                store.clone().into(),
                cipher.clone(),
                &self.live.budget,
            )
            .with_source(listing, self.engine.active_protocol()))
        }))
    }
    fn stale_listing(&self, error: &JsValue) -> bool {
        self.io.is_stale_local(error)
    }
}
