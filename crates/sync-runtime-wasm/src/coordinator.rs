use js_sys::{Function, Promise};
use sync_runtime::coordinator::{self, Coordinator, Guard, Resources, Store, Watch};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::JsFuture;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "StateStore")]
    pub type Io;
    #[wasm_bindgen(method, catch)]
    async fn owner(this: &Io, path: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method, catch)]
    async fn path(this: &Io, id: &str) -> Result<JsValue, JsValue>;
    #[wasm_bindgen(method)]
    fn stale(this: &Io) -> JsValue;
    #[wasm_bindgen(method)]
    fn changed(this: &Io, error: &JsValue) -> bool;
}

impl Store for Io {
    type Error = JsValue;
    async fn owner(&self, path: &str) -> Result<Option<String>, JsValue> {
        Ok(self.owner(path).await?.as_string())
    }
    async fn path(&self, id: &str) -> Result<Option<String>, JsValue> {
        Ok(self.path(id).await?.as_string())
    }
    fn stale(&self) -> JsValue {
        self.stale()
    }
    fn changed(&self, error: &JsValue) -> bool {
        self.changed(error)
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct StateCoordinator(pub(crate) Coordinator);
#[wasm_bindgen]
pub struct StateWatch(pub(crate) Watch);

// The host keeps the guard through the entire storage transaction, including
// rollback. Explicit free in finally releases it even on synchronous exceptions.
#[wasm_bindgen]
pub struct StateGuard {
    _guard: Guard,
}

#[wasm_bindgen]
impl StateCoordinator {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn watch(&self) -> StateWatch {
        StateWatch(self.0.watch())
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<StateGuard>")]
    pub fn lock(&self, io: Io, entries: Vec<String>, paths: Vec<String>) -> Promise {
        lock(self.0.request(Resources { entries, paths }, None), io)
    }
}

#[wasm_bindgen]
impl StateWatch {
    #[wasm_bindgen(js_name=canDispatch)]
    pub fn can_dispatch(&self, entries: Vec<String>, paths: Vec<String>) -> bool {
        self.0.can_dispatch(&Resources { entries, paths })
    }
    #[wasm_bindgen(unchecked_return_type = "Promise<StateGuard>")]
    pub fn lock(&self, io: Io, entries: Vec<String>, paths: Vec<String>) -> Promise {
        lock(self.0.request(Resources { entries, paths }), io)
    }
}

fn lock(request: coordinator::Request, io: Io) -> Promise {
    wasm_bindgen_futures::future_to_promise(async move {
        let guard = request.resolve(&io).await?;
        Ok(StateGuard { _guard: guard }.into())
    })
}

#[wasm_bindgen(typescript_custom_section)]
const TYPES: &str = r#"
export interface StateStore {
    owner(path: string): Promise<string | undefined>;
    path(id: string): Promise<string | undefined>;
    stale(): unknown;
    changed(error: unknown): boolean;
}
export function retryState<T>(work: (beginWrite: () => void) => Promise<T>, changed: (error: unknown) => boolean): Promise<T>;
"#;
#[wasm_bindgen(js_name=retryState, skip_typescript)]
pub async fn retry_state(work: Function, changed: Function) -> Result<JsValue, JsValue> {
    let writing = std::rc::Rc::new(std::cell::Cell::new(false));
    let started = writing.clone();
    let begin_write = Closure::<dyn Fn()>::new(move || started.set(true));
    coordinator::retry(
        async || {
            JsFuture::from(Promise::resolve(
                &work.call1(&JsValue::UNDEFINED, begin_write.as_ref())?,
            ))
            .await
        },
        |e| {
            !writing.get()
                && changed
                    .call1(&JsValue::UNDEFINED, e)
                    .is_ok_and(|v| v.is_truthy())
        },
    )
    .await
}
