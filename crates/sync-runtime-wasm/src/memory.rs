use js_sys::{JsString, Promise, Uint8Array};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_runtime::memory;
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::future_to_promise;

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

#[wasm_bindgen(js_name = shouldStream)]
pub fn should_stream(size: f64) -> bool {
    memory::should_stream(size)
}

type Scope = (JsString, String);

// Rust owns admission and cache policy. Ciphertext stays in JS.
#[wasm_bindgen]
#[derive(Clone)]
pub struct ByteBudget {
    inner: memory::SharedBudget<Scope, Uint8Array>,
    disposed: Rc<OnceCell<JsValue>>,
}

impl ByteBudget {
    fn check(&self) -> Result<(), JsValue> {
        self.disposed.get().cloned().map_or(Ok(()), Err)
    }

    // Enqueue before returning. JS callers can inspect pressure immediately.
    pub(crate) fn request(
        &self,
        bytes: f64,
    ) -> impl Future<Output = Result<ContentReservation, JsValue>> + use<> {
        let request = self
            .check()
            .and_then(|()| memory::Budget::request(&self.inner, bytes).map_err(invalid));
        let disposed = self.disposed.clone();
        async move {
            request?
                .await
                .map(ContentReservation)
                .ok_or_else(|| disposed.get().expect("cancelled budget").clone())
        }
    }

    pub(crate) fn exclusive(
        &self,
    ) -> impl Future<Output = Result<ContentReservation, JsValue>> + use<> {
        let bytes = self.inner.borrow().exclusive_size();
        self.request(bytes)
    }
}

#[wasm_bindgen]
impl ByteBudget {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: Option<f64>) -> Result<Self, JsValue> {
        let limit = limit.unwrap_or_else(|| memory::budget(None, false));
        Ok(Self {
            inner: Rc::new(RefCell::new(memory::Budget::new(limit).map_err(invalid)?)),
            disposed: Rc::new(OnceCell::new()),
        })
    }

    pub fn share(&self) -> Self {
        self.clone()
    }

    #[wasm_bindgen(getter, js_name = bytesInFlight)]
    pub fn reserved(&self) -> f64 {
        self.inner.borrow().reserved()
    }

    #[wasm_bindgen(getter, js_name = pendingReservations)]
    pub fn pending(&self) -> usize {
        self.inner.borrow().pending()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<ContentReservation>")]
    pub fn reserve(&self, bytes: f64) -> Promise {
        let request = self.request(bytes);
        future_to_promise(async move { request.await.map(Into::into) })
    }

    #[wasm_bindgen(js_name = reserveExclusive, unchecked_return_type = "Promise<ContentReservation>")]
    pub fn reserve_exclusive(&self) -> Promise {
        let request = self.exclusive();
        future_to_promise(async move { request.await.map(Into::into) })
    }

    #[wasm_bindgen(js_name = createRetryCache)]
    pub fn create_retry_cache(&self) -> Result<RetryCache, JsValue> {
        self.check()?;
        let id = self
            .inner
            .borrow_mut()
            .open_cache(memory::RETRY_CACHE_BYTES);
        Ok(RetryCache {
            budget: self.clone(),
            id,
        })
    }

    pub fn dispose(&self, reason: Option<js_sys::Error>) {
        let reason =
            reason.unwrap_or_else(|| js_sys::Error::new("Bytes-in-flight budget was disposed."));
        if self.disposed.set(reason.clone().into()).is_err() {
            return;
        }
        memory::Budget::cancel_pending(&self.inner);
    }
}

#[wasm_bindgen]
#[derive(Clone)]
pub struct ContentReservation(Rc<memory::Lease<Scope, Uint8Array>>);

#[wasm_bindgen]
impl ContentReservation {
    pub fn retain(&self, bytes: f64) -> Result<(), JsValue> {
        self.0.retain(bytes).map_err(invalid)
    }

    pub fn release(&self) {
        self.0.release();
    }
}

#[wasm_bindgen]
pub struct RetryCache {
    budget: ByteBudget,
    id: memory::CacheId,
}

#[wasm_bindgen]
impl RetryCache {
    pub fn share(&self, vault: JsString) -> UploadCache {
        UploadCache {
            budget: self.budget.clone(),
            id: self.id,
            vault,
        }
    }

    pub fn dispose(&self) {
        self.budget.inner.borrow_mut().close_cache(self.id);
    }
}

#[wasm_bindgen]
#[derive(Clone)]
pub struct UploadCache {
    pub(crate) budget: ByteBudget,
    id: memory::CacheId,
    vault: JsString,
}

impl UploadCache {
    pub(crate) fn get(&self, id: &str, metadata: &str) -> Option<Uint8Array> {
        self.budget
            .inner
            .borrow()
            .cached(self.id, id, &(self.vault.clone(), metadata.into()))
            .cloned()
    }

    pub(crate) fn put(&self, id: &str, metadata: &str, bytes: &Uint8Array) {
        let size = u64::from(bytes.byte_length());
        self.budget.inner.borrow_mut().cache(
            self.id,
            id.into(),
            (self.vault.clone(), metadata.into()),
            bytes.clone(),
            size,
        );
    }

    pub(crate) fn forget(&self, id: &str) {
        self.budget.inner.borrow_mut().forget(self.id, id);
    }
}
