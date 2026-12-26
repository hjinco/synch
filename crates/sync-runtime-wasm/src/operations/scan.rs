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
    fn list(this: &Scan) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name = scanEvents)]
    fn scan_events(this: &Scan) -> Option<crate::diagnostics::Sink>;
}

impl Scan {
    pub(super) fn deleted(&self, paths: Vec<String>) -> Result<(), JsValue> {
        if let Some(sink) = self.scan_events() {
            for path in paths {
                sink.emit(&serde_json::json!({
                    "type": "local_file_queued", "operation": "delete", "source": "scan", "path": path
                }))?;
            }
        }
        Ok(())
    }
}

impl sync_runtime::operations::ScanHost for Run {
    type Listing = crate::local::Io<crate::local::ScanSource>;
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
        let width = scan
            .workers()
            .or_else(|| self.live.budget.resource_limits().is_some().then_some(16.));
        #[cfg(feature = "test-support")]
        let width = store.scan_hash_concurrency().or(width);
        let options = sync_runtime::reconcile::Options::new(
            scan.lookup(),
            scan.aliases(),
            scan.check_hidden(),
            width,
        );
        let stages =
            sync_resources::memory::LocalStages::new(self.live.stages.as_ref(), js_sys::Date::now);
        let index = self.scans.current();
        // A transient edit gets a fresh listing before we defer individual reads.
        let listed = std::cell::Cell::new(false);
        Ok((options, async move || {
            let protocol = self.edit_protocol().await?;
            let listing = stages
                .disk(async |hold| {
                    Ok(crate::platform::wait_held(scan.list(), hold)
                        .await?
                        .unchecked_into::<crate::local::Listing>())
                })
                .await?;
            let mut io = crate::local::Io::with_cipher(
                scan.clone().into(),
                store.clone(),
                cipher.clone(),
                &self.live.budget,
            )
            .with_source(
                crate::local::ScanSource {
                    can_snapshot: listing.can_snapshot(),
                    listing,
                    run: self.clone(),
                    retrying: listed.replace(true),
                    index: index.clone(),
                },
                stages.clone(),
                self.engine.clone(),
            );
            io.set_protocol(protocol);
            Ok(io)
        }))
    }
    fn stale_listing(&self, error: &JsValue) -> bool {
        self.io.is_stale_local(error)
    }
}
