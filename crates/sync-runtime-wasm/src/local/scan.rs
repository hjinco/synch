use crate::session::Run;
use std::rc::Rc;
use sync_runtime::session::{FileSelection, RulesHost};
use wasm_bindgen::prelude::*;

// Keep a full pass as a backstop for missed ordinary vault events.
const FULL_SCAN_MS: f64 = 15. * 60_000.;

#[derive(Clone)]
pub(crate) struct PollSnapshot {
    rules: Rc<FileSelection>,
    pub(crate) watch: Rc<sync_runtime::execution::coordinator::PollWatch>,
    started: f64,
    files: JsValue,
}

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
    fn list(this: &Scan, polling: bool) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name=pollSnapshot)]
    fn poll_snapshot(this: &crate::local::Listing) -> JsValue;
    #[wasm_bindgen(method, catch, js_name=pollUnchanged)]
    fn poll(this: &Scan, files: &JsValue) -> Result<js_sys::Promise, JsValue>;
    #[wasm_bindgen(method, getter, js_name = scanEvents)]
    fn scan_events(this: &Scan) -> Option<crate::diagnostics::Sink>;
}

impl Scan {
    pub(crate) fn deleted(&self, paths: Vec<String>) -> Result<(), JsValue> {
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

impl sync_runtime::session::ScanHost for Run {
    type Listing = crate::local::Io<crate::local::ScanSource>;
    async fn poll_unchanged(&self) -> bool {
        let cache = self.scans.current();
        cache.uploads.clear();
        let Some(snapshot) = cache.poll.borrow().clone() else {
            return false;
        };
        if snapshot.watch.changed()
            || !(0.0..FULL_SCAN_MS).contains(&(js_sys::Date::now() - snapshot.started))
            || !self
                .current_rules()
                .is_ok_and(|r| Rc::ptr_eq(&r, &snapshot.rules))
        {
            return false;
        }
        if !snapshot.rules.rules.needs_polling() {
            return true;
        }
        let scan = Scan::from(self.vault.clone());
        let stages =
            sync_resources::memory::LocalStages::new(self.live.stages.as_ref(), js_sys::Date::now);
        // Errors (including a rename during enumeration) get the normal
        // listing retry and error reporting path.
        stages
            .disk(async |hold| crate::platform::wait_held(scan.poll(&snapshot.files), hold).await)
            .await
            .is_ok_and(|same| same.as_bool() == Some(true))
            && !snapshot.watch.changed()
    }
    fn prepare_listing(
        &self,
        store: crate::store::Store,
    ) -> Result<
        (
            sync_runtime::local::reconcile::Options,
            impl AsyncFn() -> Result<Self::Listing, JsValue>,
        ),
        JsValue,
    > {
        let index = self.scans.current();
        index.poll.take();
        let rules = self.current_rules()?;
        let scan = Scan::from(self.vault.clone());
        let cipher = crate::crypto::open_cipher(&scan)?;
        let width = scan
            .workers()
            .or_else(|| self.live.budget.resource_limits().is_some().then_some(16.));
        #[cfg(feature = "test-support")]
        let width = store.scan_hash_concurrency().or(width);
        let options = sync_runtime::local::reconcile::Options::new(
            scan.lookup(),
            scan.aliases(),
            scan.check_hidden(),
            width,
        );
        let stages =
            sync_resources::memory::LocalStages::new(self.live.stages.as_ref(), js_sys::Date::now);
        // A transient edit gets a fresh listing before we defer individual reads.
        let listed = std::cell::Cell::new(false);
        Ok((options, async move || {
            let protocol = self.edit_protocol().await?;
            let started = js_sys::Date::now();
            let watch = crate::coordinator::for_store(&store).watch_poll(&rules.rules.config_dir);
            let listing = stages
                .disk(async |hold| {
                    Ok(
                        crate::platform::wait_held(scan.list(rules.rules.needs_polling()), hold)
                            .await?
                            .unchecked_into::<crate::local::Listing>(),
                    )
                })
                .await?;
            let files = listing.poll_snapshot();
            let poll = (!rules.rules.needs_polling() || !files.is_null_or_undefined()).then(|| {
                PollSnapshot {
                    rules: rules.clone(),
                    watch,
                    started,
                    files,
                }
            });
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
                    poll: poll.into(),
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
