//! JS runtime handle. The Rust runtime owns queueing, session lifetimes and vault changes.
mod commands;
mod lifecycle;
#[cfg(feature = "test-support")]
mod testing;

use crate::{
    connection::{Io, start},
    local::encode,
    rules::path as valid,
    session::{Live, Run},
    store::Store,
};
use js_sys::{JsString, Promise};
use std::{cell::RefCell, rc::Rc};
use sync_runtime::session::{self, RulesHost};
use wasm_bindgen::prelude::*;

pub(crate) type Engine = sync_runtime::SyncRuntime<crate::connection::Socket, Store>;

#[wasm_bindgen]
pub struct SyncRuntime {
    pub(crate) engine: Rc<Engine>,
    pub(crate) session: Rc<RefCell<Option<Run>>>,
    pub(crate) disposal: RefCell<Option<Promise>>,
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('../types').SyncStopScope")]
    pub type StopScope;

    #[wasm_bindgen(method, getter)]
    fn app(this: &Io) -> crate::app::App;

}

impl StopScope {
    pub(crate) fn decode(scope: Option<Self>) -> sync_runtime::runtime::StopScope {
        use sync_runtime::runtime::StopScope;
        match scope.and_then(|s| s.as_string()).as_deref() {
            Some("auto-sync") => StopScope::AutoSync,
            _ => StopScope::All,
        }
    }
}

#[wasm_bindgen]
impl SyncRuntime {
    #[wasm_bindgen(constructor)]
    pub fn new(io: Io, shared: &crate::memory::SharedBudget) -> Result<Self, JsValue> {
        let live = Live::open(shared.budget(), crate::transfer::Browser)?;
        let app = io.app();
        let engine = Rc::new(Engine::default());
        let session = Rc::new(RefCell::new(None));
        let vault = io.vault();
        let run = Run {
            session: Rc::downgrade(&session),
            live,
            engine: engine.clone(),
            rules: Default::default(),
            scans: Default::default(),
            app,
            files: crate::transfer::callbacks::FileCallbacks::new(&vault),
            vault,
            io,
        };
        session.replace(Some(run));
        Ok(Self {
            engine,
            session,
            disposal: RefCell::default(),
        })
    }

    #[wasm_bindgen(js_name=setRecording)]
    pub fn set_recording(&self, enabled: bool) {
        self.engine.set_recording(enabled);
    }

    #[wasm_bindgen(js_name=hasInFlightSync)]
    pub fn has_in_flight_sync(&self) -> bool {
        self.run().is_ok() && self.engine.has_in_flight_sync()
    }

    /// Return one ID per path, or null for invalid, excluded or missing files.
    #[wasm_bindgen(js_name=getPresenceEntryIds, unchecked_return_type="(string | null)[]")]
    pub async fn presence_entry_ids(
        &self,
        #[wasm_bindgen(unchecked_param_type = "readonly string[]")] paths: Vec<JsString>,
    ) -> Result<JsValue, JsValue> {
        let names = paths.iter().map(|name| valid(name).ok()).collect();
        encode(&self.engine.presence_entry_ids(&self.run()?, names).await?)
    }

    #[wasm_bindgen(js_name=getPresencePath, unchecked_return_type="string | null")]
    pub async fn presence_path(&self, id: String) -> Result<JsValue, JsValue> {
        let path = self
            .engine
            .path_for_entry_if(id, |path| {
                Ok(self.current_rules()?.rules.select(path, false).included)
            })
            .await?;
        Ok(path.map(JsValue::from).unwrap_or(JsValue::NULL))
    }
}

impl SyncRuntime {
    pub(crate) fn store(&self) -> Option<Store> {
        self.engine.store()
    }

    fn current_rules(&self) -> Result<Rc<session::FileSelection>, JsValue> {
        self.run()?.current_rules()
    }

    // Poll immediately so session work is admitted before a reentrant shutdown.
    // Failures, including a released host, must reject the returned promise.
    pub(crate) fn session_promise(
        &self,
        work: impl AsyncFnOnce(Run) -> Result<JsValue, JsValue> + 'static,
    ) -> Promise {
        let run = self.run();
        start(async move { work(run?).await })
    }

    pub(crate) fn run(&self) -> Result<Run, JsValue> {
        self.session
            .borrow()
            .clone()
            .ok_or_else(|| js_sys::Error::new("Sync runtime is disposed.").into())
    }
}
