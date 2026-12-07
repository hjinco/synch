use crate::{
    local::{decode, encode},
    operations::Operations,
};
use sync_runtime::scheduler::{self, Driver, Pushed};
use wasm_bindgen::prelude::*;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./scheduler-ports').DrainIO")]
    pub type Io;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn reset(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn terminal(this: &Io, error: &JsValue) -> Result<bool, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn priority(this: &Io, error: &JsValue) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn report(this: &Io, error: &JsValue) -> Result<(), JsValue>;
    #[wasm_bindgen(method,catch,js_name=retryState)]
    fn retry_state(this: &Io) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    fn retry(this: &Io, retry: JsValue) -> Result<(), JsValue>;
}

methods!(Driver {
    connect() -> bool;
    pull() -> ();
    push(priority: Vec<String>) -> Pushed;
    quota() -> ();
    base(id: &str) -> Option<u64>;
    deferred(id: &str) -> bool;
    recover(ids: Vec<String>) -> bool;
}
    type Error = JsValue;

    fn stale(&self) -> JsValue {
        self.stale()
    }

    fn reset(&self) -> Result<(), JsValue> {
        self.reset()
    }
);

#[wasm_bindgen]
impl Operations {
    pub fn active(&self) -> bool {
        self.core.schedule.borrow().active()
    }

    #[wasm_bindgen(unchecked_return_type = "import('./scheduler-ports').ScheduleStatus")]
    pub fn status(&self) -> Result<JsValue, JsValue> {
        let status = self.core.schedule.borrow().status();
        let value = encode(&status)?;
        js_sys::Reflect::set(
            &value,
            &"generation".into(),
            &JsValue::from(status.generation),
        )?;
        Ok(value)
    }

    #[wasm_bindgen(js_name=isCurrent)]
    pub fn is_current(&self, run: u64) -> bool {
        self.core.schedule.borrow().is_current(run)
    }
    #[wasm_bindgen(js_name=shouldYieldPush)]
    pub fn should_yield_push(&self, run: u64) -> bool {
        self.core.schedule.borrow().should_yield_push(run)
    }

    #[wasm_bindgen(unchecked_return_type = "'connecting' | 'live' | 'reconnecting' | undefined")]
    pub fn dispatch(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "'start' | 'stop' | 'connect' | 'connected' | 'reconnect'"
        )]
        event: JsValue,
    ) -> Result<Option<String>, JsValue> {
        let event = decode(event)?;
        Ok(self
            .core
            .schedule
            .borrow_mut()
            .dispatch(event)
            .map(str::to_owned))
    }
    pub fn queue(
        &self,
        #[wasm_bindgen(unchecked_param_type = "'push' | 'pull' | 'both'")] work: JsValue,
    ) -> Result<(), JsValue> {
        let work = decode(work)?;
        self.core.schedule.borrow_mut().queue(work);
        Ok(())
    }
    #[wasm_bindgen(js_name=localChange,unchecked_return_type="'ignore' | 'queue' | 'debounce'")]
    pub fn local_change(&self, deferred: bool) -> String {
        self.core
            .schedule
            .borrow_mut()
            .local_change(deferred)
            .into()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn drain(&self, run: u64, io: Io) -> js_sys::Promise {
        let work = scheduler::drain(self.core.schedule.clone(), run, io);
        wasm_bindgen_futures::future_to_promise(async move {
            work.await?;
            Ok(JsValue::UNDEFINED)
        })
    }
    #[wasm_bindgen(unchecked_return_type = "'continue' | 'idle' | 'done'")]
    pub fn settle(&self, run: u64, retrying: bool, blocked: bool, debounced: bool) -> String {
        self.core
            .schedule
            .borrow_mut()
            .settle(run, retrying, blocked, debounced)
            .into()
    }
    #[wasm_bindgen(js_name=nextReconnect)]
    pub fn next_reconnect(&self, base: f64, max: f64) -> f64 {
        self.core.schedule.borrow_mut().next_reconnect(base, max)
    }
    #[wasm_bindgen(js_name=resetReconnect)]
    pub fn reset_reconnect(&self) {
        self.core.schedule.borrow_mut().reset_reconnect()
    }
}

impl scheduler::Runtime for Io {
    fn terminal(&self, error: &JsValue) -> Result<bool, JsValue> {
        self.terminal(error)
    }
    fn priority(&self, error: &JsValue) -> Result<Option<Vec<String>>, JsValue> {
        decode(self.priority(error)?)
    }
    fn report(&self, error: &JsValue) -> Result<(), JsValue> {
        self.report(error)
    }
    fn retry_state(&self) -> Result<scheduler::RetryState, JsValue> {
        decode(self.retry_state()?)
    }
    fn retry(&self, retry: Option<scheduler::Retry>) -> Result<(), JsValue> {
        self.retry(encode(&retry)?)
    }
}
