use js_sys::{Error, Function, Promise, Uint8Array};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_runtime::transfer::{self, Direction, Transfers};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::{JsFuture, spawn_local};

// A JS number passed directly to a Wasm u16 would silently wrap.
pub(crate) fn status_code(value: f64) -> Option<u16> {
    let code = value as u16;
    (f64::from(code) == value).then_some(code)
}

#[wasm_bindgen(js_name = uploadedBytes)]
pub fn uploaded_bytes(status: f64, size: f64) -> Option<f64> {
    transfer::uploaded_bytes(status_code(status)?, size)
}

#[wasm_bindgen(js_name = downloadSucceeded)]
pub fn download_succeeded(status: f64) -> bool {
    status_code(status).is_some_and(transfer::download_succeeded)
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = performance)]
    fn now() -> f64;
}

fn congested(error: &JsValue) -> bool {
    // A rejected request can carry any JS value. Never mask the original failure.
    let field = |key| crate::platform::get(error, key).ok();
    let status = field("status").and_then(|value| status_code(value.as_f64()?));
    let name = field("name").and_then(|value| value.as_string());
    let code = field("code").and_then(|value| value.as_string());
    transfer::congested(status, name.as_deref(), code.as_deref())
}

struct Job {
    work: Function,
    resolve: Function,
    reject: Function,
}

impl Job {
    fn cancel(self) {
        let error = Error::new("Transfer scheduler is closed.");
        let _ = self.reject.call1(&JsValue::UNDEFINED, &error);
    }

    async fn run(&self, direction: Direction) -> Result<(JsValue, f64), JsValue> {
        let promise = self.work.call0(&JsValue::UNDEFINED)?;
        let result = JsFuture::from(Promise::resolve(&promise)).await?;
        match direction {
            Direction::Upload => Ok((
                JsValue::UNDEFINED,
                result
                    .as_f64()
                    .ok_or_else(|| Error::new("Missing upload size"))?,
            )),
            Direction::Download => {
                // Read the length on the JS handle. Ciphertext stays in its original buffer.
                let bytes = result
                    .dyn_ref::<Uint8Array>()
                    .ok_or_else(|| Error::new("Missing download bytes"))?;
                let size = f64::from(bytes.byte_length());
                Ok((result, size))
            }
        }
    }
}

#[derive(Default)]
struct State {
    queue: Transfers<Job>,
    drained: Option<Function>,
}

impl State {
    fn start(state: &Rc<RefCell<Self>>, direction: Direction, jobs: Vec<Job>) {
        for job in jobs {
            let state = state.clone();
            let started = now();
            spawn_local(async move {
                match job.run(direction).await {
                    Ok((value, bytes)) => {
                        let elapsed = now() - started;
                        state
                            .borrow_mut()
                            .queue
                            .succeeded(direction, bytes, elapsed);
                        let _ = job.resolve.call1(&JsValue::UNDEFINED, &value);
                    }
                    Err(error) => {
                        let overloaded = congested(&error);
                        let time = now();
                        state.borrow_mut().queue.failed(direction, time, overloaded);
                        let _ = job.reject.call1(&JsValue::UNDEFINED, &error);
                    }
                }
                drop(job);
                // Let a result handler close the queue before admitting the next job.
                let _ = JsFuture::from(Promise::resolve(&JsValue::UNDEFINED)).await;
                let time = now();
                let next = state.borrow_mut().queue.release(direction, time);
                Self::start(&state, direction, next);
                Self::finish_close(&state);
            });
        }
    }

    fn finish_close(state: &RefCell<Self>) {
        if state.borrow().queue.drained() {
            let done = state.borrow_mut().drained.take();
            if let Some(done) = done {
                let _ = done.call0(&JsValue::UNDEFINED);
            }
        }
    }
}

#[wasm_bindgen]
#[derive(Default)]
pub struct BlobTransfers {
    state: Rc<RefCell<State>>,
    closing: OnceCell<Promise>,
}

impl BlobTransfers {
    fn submit(&self, direction: Direction, work: Function) -> Promise {
        Promise::new(&mut |resolve, reject| {
            let job = Job {
                work: work.clone(),
                resolve,
                reject,
            };
            let time = now();
            let ready = self.state.borrow_mut().queue.submit(direction, job, time);
            match ready {
                Ok(jobs) => State::start(&self.state, direction, jobs),
                Err(job) => job.cancel(),
            }
        })
    }
}

#[wasm_bindgen]
impl BlobTransfers {
    #[wasm_bindgen(constructor)]
    pub fn new() -> Self {
        Self::default()
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn upload(
        &self,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<number>")] work: Function,
    ) -> Promise {
        self.submit(Direction::Upload, work)
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<Uint8Array>")]
    pub fn download(
        &self,
        #[wasm_bindgen(unchecked_param_type = "() => Promise<Uint8Array>")] work: Function,
    ) -> Promise {
        self.submit(Direction::Download, work)
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn dispose(&self) -> Promise {
        self.closing
            .get_or_init(|| {
                Promise::new(&mut |resolve, _| {
                    let queued = self.state.borrow_mut().queue.close();
                    self.state.borrow_mut().drained = Some(resolve);
                    for job in queued {
                        job.cancel();
                    }
                    State::finish_close(&self.state);
                })
            })
            .clone()
    }
}
