use js_sys::{Function, JsString, Promise, Uint8Array};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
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

#[wasm_bindgen(js_name = shouldStream)]
pub fn should_stream(size: f64) -> bool {
    memory::should_stream(size)
}

struct Waiter {
    resolve: Function,
    reject: Function,
}

// Keep ciphertext in JS. The cache holds a handle and the original JS vault
// identity. Blob IDs and authenticated metadata already come from Rust.
type Shared = Rc<RefCell<memory::Budget<Waiter, (JsString, String), Uint8Array>>>;

fn wake(budget: &Shared, ready: Vec<(Waiter, memory::Reservation)>) {
    for (waiter, allocation) in ready {
        let value = JsValue::from(ContentReservation {
            held: Some((budget.clone(), allocation)),
        });
        let _ = waiter.resolve.call1(&JsValue::UNDEFINED, &value);
    }
}

#[wasm_bindgen]
pub struct ByteBudget {
    inner: Shared,
    disposed: OnceCell<JsValue>,
}

impl ByteBudget {
    fn check(&self) -> Result<(), JsValue> {
        match self.disposed.get() {
            Some(error) => Err(error.clone()),
            None => Ok(()),
        }
    }

    fn request(&self, bytes: f64) -> Promise {
        if let Err(error) = self.check() {
            return Promise::reject(&error);
        }
        Promise::new(&mut |resolve, reject| {
            let waiter = Waiter {
                resolve,
                reject: reject.clone(),
            };
            let result = self.inner.borrow_mut().acquire(bytes, waiter);
            match result {
                Ok(ready) => wake(&self.inner, ready),
                Err(message) => {
                    let _ = reject.call1(&JsValue::UNDEFINED, &invalid(message));
                }
            }
        })
    }
}

#[wasm_bindgen]
impl ByteBudget {
    #[wasm_bindgen(constructor)]
    pub fn new(limit: Option<f64>) -> Result<Self, JsValue> {
        let limit = limit.unwrap_or_else(|| memory::budget(None, false));
        Ok(Self {
            inner: Rc::new(RefCell::new(memory::Budget::new(limit).map_err(invalid)?)),
            disposed: OnceCell::new(),
        })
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
        self.request(bytes)
    }

    #[wasm_bindgen(js_name = reserveExclusive, unchecked_return_type = "Promise<ContentReservation>")]
    pub fn reserve_exclusive(&self) -> Promise {
        let bytes = self.inner.borrow().exclusive_size();
        self.request(bytes)
    }

    #[wasm_bindgen(js_name = createRetryCache)]
    pub fn create_retry_cache(&self) -> Result<RetryCache, JsValue> {
        self.check()?;
        let id = self
            .inner
            .borrow_mut()
            .open_cache(memory::RETRY_CACHE_BYTES);
        Ok(RetryCache {
            budget: self.inner.clone(),
            id,
        })
    }

    pub fn dispose(&self, reason: Option<js_sys::Error>) {
        let reason =
            reason.unwrap_or_else(|| js_sys::Error::new("Bytes-in-flight budget was disposed."));
        if self.disposed.set(reason.clone().into()).is_err() {
            return;
        }
        let waiting = self.inner.borrow_mut().cancel();
        for waiter in waiting {
            let _ = waiter.reject.call1(&JsValue::UNDEFINED, &reason);
        }
    }
}

#[wasm_bindgen]
pub struct ContentReservation {
    held: Option<(Shared, memory::Reservation)>,
}

// wasm-bindgen also exposes free() and Symbol.dispose. Both must return the
// allocation and wake waiters just like an explicit release.
impl Drop for ContentReservation {
    fn drop(&mut self) {
        self.release();
    }
}

#[wasm_bindgen]
impl ContentReservation {
    pub fn retain(&mut self, bytes: f64) -> Result<(), JsValue> {
        let (budget, held) = self
            .held
            .as_mut()
            .ok_or_else(|| invalid("Content reservation was released."))?;
        budget.borrow_mut().retain(held, bytes).map_err(invalid)
    }

    pub fn release(&mut self) {
        if let Some((budget, held)) = self.held.take() {
            let ready = budget.borrow_mut().release(held);
            wake(&budget, ready);
        }
    }
}

#[wasm_bindgen]
pub struct RetryCache {
    budget: Shared,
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
        self.budget.borrow_mut().close_cache(self.id);
    }
}

#[wasm_bindgen]
#[derive(Clone)]
pub struct UploadCache {
    budget: Shared,
    id: memory::CacheId,
    vault: JsString,
}

impl UploadCache {
    pub(crate) fn get(&self, id: &str, metadata: &str) -> Option<Uint8Array> {
        self.budget
            .borrow()
            .cached(self.id, id, &(self.vault.clone(), metadata.into()))
            .cloned()
    }

    pub(crate) fn put(&self, id: &str, metadata: &str, bytes: &Uint8Array) {
        let size = u64::from(bytes.byte_length());
        self.budget.borrow_mut().cache(
            self.id,
            id.into(),
            (self.vault.clone(), metadata.into()),
            bytes.clone(),
            size,
        );
    }

    pub(crate) fn forget(&self, id: &str) {
        self.budget.borrow_mut().forget(self.id, id);
    }
}
