use crate::{
    local::{decode, encode},
    operations::Operations,
};
use js_sys::{Error, Function, Promise};
use sync_runtime::scheduler::{
    Event,
    lifecycle::{self, Replica, Session},
};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, future_to_promise};

#[wasm_bindgen]
extern "C" {
    pub type Io;
    #[wasm_bindgen(method)]
    fn attached(this: &Io) -> bool;
    #[wasm_bindgen(method)]
    fn mismatch(this: &Io) -> JsValue;
    #[wasm_bindgen(method, catch)]
    fn subscribe(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn scheduled(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn live(this: &Io) -> Result<(), JsValue>;
    #[wasm_bindgen(method, catch)]
    fn ready(this: &Io) -> Result<(), JsValue>;
}

methods!(Session {
    unblock() -> bool;
    newly_included => newlyIncluded() -> bool;
}
    type Error = JsValue;
    fn attached(&self) -> bool { self.attached() }
    fn mismatch(&self) -> JsValue { self.mismatch() }
    fn subscribe(&self) -> Result<(), JsValue> { self.subscribe() }
    fn scheduled(&self) -> Result<(), JsValue> { self.scheduled() }
    fn live(&self) -> Result<(), JsValue> { self.live() }
    fn ready(&self) -> Result<(), JsValue> { self.ready() }
);

methods!(Replica {
    dirty() -> bool;
    blocked(reason: &str) -> bool;
    pull() -> ();
}
    type Error = JsValue;
    fn invalid(message: &'static str) -> JsValue { Error::new(message).into() }
);

fn promise(work: impl Future<Output = Result<(), JsValue>> + 'static) -> Promise {
    future_to_promise(async move {
        work.await?;
        Ok(JsValue::UNDEFINED)
    })
}

fn invoke(f: &Function) -> impl Future<Output = Result<JsValue, JsValue>> + use<> {
    let result = f.call0(&JsValue::UNDEFINED);
    async move { JsFuture::from(Promise::resolve(&result?)).await }
}

#[wasm_bindgen]
impl Operations {
    #[wasm_bindgen(getter)]
    pub fn disposed(&self) -> bool {
        self.core.schedule.borrow().disposed()
    }

    #[wasm_bindgen(js_name=assertOpen)]
    pub fn assert_open(&self) -> Result<(), JsValue> {
        Ok(self
            .core
            .schedule
            .borrow()
            .check_open()
            .map_err(Error::new)?)
    }

    #[wasm_bindgen(js_name=sharedSession)]
    pub fn shared_session(&self) -> Result<bool, JsValue> {
        Ok(self
            .core
            .schedule
            .borrow()
            .shared_session()
            .map_err(Error::new)?)
    }

    pub fn start(&self) -> Result<bool, JsValue> {
        Ok(self
            .core
            .schedule
            .borrow_mut()
            .start()
            .map_err(Error::new)?)
    }

    pub fn stop(&self) {
        self.core.schedule.borrow_mut().stop();
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn shutdown(
        &self,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] stop: Function,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<void>")] release: Function,
    ) -> Promise {
        let work = self.core.shutdown(
            move || {
                let stopped = invoke(&stop);
                async move { stopped.await.map(drop) }
            },
            async move || invoke(&release).await.map(drop),
        );
        promise(work)
    }

    #[wasm_bindgen(js_name=readOnly,unchecked_return_type="Promise<void>")]
    pub fn read_only(
        &self,
        busy: bool,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler-ports').ReplicaIO")] io: Io,
    ) -> Result<Promise, JsValue> {
        Ok(promise(lifecycle::read_only(
            self.core.schedule.clone(),
            busy || self.core.sockets.busy(),
            io,
        )?))
    }

    pub fn connecting(&self) -> bool {
        self.core
            .schedule
            .borrow_mut()
            .dispatch(Event::Connect)
            .is_some()
    }

    #[wasm_bindgen(unchecked_return_type = "[number, boolean] | null")]
    pub fn reconnect(&self, run: u64, base: f64, max: f64) -> Result<JsValue, JsValue> {
        let plan = self.core.schedule.borrow_mut().reconnect(run, base, max);
        encode(&plan)
    }

    #[wasm_bindgen(js_name=initializeSession)]
    pub async fn initialize_session(
        &self,
        run: u64,
        #[wasm_bindgen(unchecked_param_type = "number")] local: JsValue,
        #[wasm_bindgen(unchecked_param_type = "number")] server: JsValue,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler-ports').SessionIO")] io: Io,
    ) -> Result<(), JsValue> {
        lifecycle::initialize(
            &self.core.schedule,
            run,
            decode(local)?,
            decode(server)?,
            &io,
        )
        .await
    }

    #[wasm_bindgen(js_name=applyPolicy)]
    pub async fn apply_policy(
        &self,
        run: u64,
        #[wasm_bindgen(unchecked_param_type = "import('./scheduler-ports').SessionIO")] io: Io,
    ) -> Result<bool, JsValue> {
        lifecycle::policy(&self.core.schedule, run, &io).await
    }

    pub async fn poll(
        &self,
        run: u64,
        #[wasm_bindgen(
            unchecked_param_type = "() => Promise<{ filesQueuedForUpsert: number; filesQueuedForDelete: number }>"
        )]
        scan: Function,
    ) -> Result<bool, JsValue> {
        lifecycle::poll(&self.core.schedule, run, async || {
            decode(invoke(&scan).await?)
        })
        .await
    }
}

#[wasm_bindgen(js_name=runSocket, skip_typescript)]
pub fn run_socket(ops: &Operations, work: Function) -> Promise {
    future_to_promise(ops.core.sockets.submit(move || invoke(&work)))
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export function runSocket<T>(ops: Operations, work: () => Promise<T>): Promise<T>;
"#;
