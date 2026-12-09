use js_sys::Uint8Array;
use std::{
    cell::{OnceCell, RefCell},
    rc::{Rc, Weak},
};
use sync_runtime::memory;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(js_name = memoryBudget)]
pub fn memory_budget(total: Option<f64>, mobile: bool) -> f64 {
    memory::budget(total, mobile)
}

fn invalid(message: &str) -> JsValue {
    js_sys::TypeError::new(message).into()
}

#[wasm_bindgen(js_name = fileChunkBytes)]
pub fn file_chunk_bytes() -> u32 {
    memory::FILE_CHUNK_BYTES
}

type Scope = (String, String);

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(typescript_type = "import('./content/content-runtime').SharedBudget")]
    #[derive(PartialEq)]
    pub type SharedBudget;
    #[wasm_bindgen(method, getter)]
    fn limit(this: &SharedBudget) -> Option<f64>;
    #[wasm_bindgen(method, getter)]
    fn reason(this: &SharedBudget) -> JsValue;
}

struct State {
    owner: Option<SharedBudget>,
    inner: memory::SharedBudget<Scope, Uint8Array>,
    disposed: OnceCell<JsValue>,
}

#[derive(Clone)]
pub(crate) struct ByteBudget(Rc<State>);

// Only explicitly shared content needs identity across separate calls. Weak
// entries retain neither a JS owner nor its cache after the last Rust user.
thread_local! {
    static SHARED: RefCell<Vec<Weak<State>>> = const { RefCell::new(Vec::new()) };
}

fn existing(owner: &SharedBudget) -> Option<ByteBudget> {
    SHARED.with_borrow_mut(|entries| {
        entries.retain(|entry| entry.strong_count() != 0);
        entries
            .iter()
            .filter_map(Weak::upgrade)
            .find(|state| state.owner.as_ref() == Some(owner))
            .map(ByteBudget)
    })
}

#[wasm_bindgen(js_name = cancelSharedReads)]
pub fn cancel_shared_reads(owner: &SharedBudget) {
    let Some(budget) = existing(owner) else {
        return;
    };
    if budget.0.disposed.set(owner.reason()).is_ok() {
        memory::Budget::cancel_pending(&budget.0.inner);
    }
}

impl ByteBudget {
    pub(crate) fn open(limit: Option<f64>, owner: Option<SharedBudget>) -> Result<Self, JsValue> {
        let limit = if let Some(key) = &owner {
            let reason = key.reason();
            if !reason.is_undefined() {
                return Err(reason);
            }
            if let Some(budget) = existing(key) {
                return Ok(budget);
            }
            key.limit()
        } else {
            limit
        };
        let limit = limit.unwrap_or_else(|| memory::budget(None, false));
        let state = Rc::new(State {
            owner,
            inner: Rc::new(RefCell::new(memory::Budget::new(limit).map_err(invalid)?)),
            disposed: OnceCell::new(),
        });
        if state.owner.is_some() {
            SHARED.with_borrow_mut(|entries| entries.push(Rc::downgrade(&state)));
        }
        Ok(Self(state))
    }

    pub(crate) fn create_retry_cache(&self) -> Result<RetryCache, JsValue> {
        self.check()?;
        let id = self
            .0
            .inner
            .borrow_mut()
            .open_cache(memory::RETRY_CACHE_BYTES);
        Ok(RetryCache {
            budget: self.clone(),
            id,
        })
    }

    pub(crate) fn pending(&self) -> usize {
        self.0.inner.borrow().pending()
    }

    fn check(&self) -> Result<(), JsValue> {
        self.0.disposed.get().cloned().map_or(Ok(()), Err)
    }

    pub(crate) fn request(
        &self,
        bytes: f64,
    ) -> impl Future<Output = Result<ContentReservation, JsValue>> + use<> {
        let request = self
            .check()
            .and_then(|()| memory::Budget::request(&self.0.inner, bytes).map_err(invalid));
        let state = self.0.clone();
        async move {
            request?
                .await
                .map(|lease| ContentReservation {
                    lease,
                    _owner: state.clone(),
                })
                .ok_or_else(|| state.disposed.get().expect("cancelled budget").clone())
        }
    }

    pub(crate) fn exclusive(
        &self,
    ) -> impl Future<Output = Result<ContentReservation, JsValue>> + use<> {
        let bytes = self.0.inner.borrow().exclusive_size();
        self.request(bytes)
    }
}

#[derive(Clone)]
pub struct ContentReservation {
    lease: Rc<memory::Lease<Scope, Uint8Array>>,
    // A reservation may outlive the operation that admitted it.
    _owner: Rc<State>,
}

impl ContentReservation {
    pub fn retain(&self, bytes: f64) -> Result<(), JsValue> {
        self.lease.retain(bytes).map_err(invalid)
    }

    pub fn release(&self) {
        self.lease.release();
    }
}

pub(crate) struct RetryCache {
    pub(crate) budget: ByteBudget,
    id: memory::CacheId,
}

impl Drop for RetryCache {
    fn drop(&mut self) {
        self.budget.0.inner.borrow_mut().close_cache(self.id);
    }
}

impl RetryCache {
    pub(crate) fn get(&self, vault: &str, id: &str, metadata: &str) -> Option<Uint8Array> {
        self.budget
            .0
            .inner
            .borrow()
            .cached(self.id, id, &(vault.into(), metadata.into()))
            .cloned()
    }

    pub(crate) fn put(&self, vault: &str, id: &str, metadata: &str, bytes: &Uint8Array) {
        let size = u64::from(bytes.byte_length());
        self.budget.0.inner.borrow_mut().cache(
            self.id,
            id.into(),
            (vault.into(), metadata.into()),
            bytes.clone(),
            size,
        );
    }

    pub(crate) fn forget(&self, id: &str) {
        self.budget.0.inner.borrow_mut().forget(self.id, id);
    }
}
