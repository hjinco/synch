use crate::platform::{Transfer, get, wait};
use js_sys::{ArrayBuffer, Error, Function, Promise, Uint8Array};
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

#[wasm_bindgen]
extern "C" {
    // Constructing a view on a detached response buffer throws synchronously.
    #[wasm_bindgen(js_name=Uint8Array, extends=Uint8Array)]
    type DownloadBytes;
    #[wasm_bindgen(constructor, catch, js_class=Uint8Array)]
    fn new(buffer: &ArrayBuffer) -> Result<DownloadBytes, JsValue>;
    #[wasm_bindgen(js_namespace = performance)]
    fn now() -> f64;
    #[wasm_bindgen(method, catch, js_name=end)]
    fn finish_stage(this: &Transfer, stage: &str, ok: bool) -> Result<(), JsValue>;
}

fn congested(error: &JsValue) -> bool {
    // A rejected request can carry any JS value. Never mask the original failure.
    let field = |key| crate::platform::get(error, key).ok();
    let status = field("status").and_then(|value| status_code(value.as_f64()?));
    let name = field("name").and_then(|value| value.as_string());
    let code = field("code").and_then(|value| value.as_string());
    transfer::congested(status, name.as_deref(), code.as_deref())
}

#[derive(Clone, Copy)]
enum Request {
    Upload(f64),
    Download,
}

impl Request {
    fn direction(self) -> Direction {
        match self {
            Self::Upload(_) => Direction::Upload,
            Self::Download => Direction::Download,
        }
    }
    fn stage(self) -> &'static str {
        match self {
            Self::Upload(_) => "upload",
            Self::Download => "download",
        }
    }
}

struct Job {
    request: Request,
    failure: Function,
    log: Option<Transfer>,
    work: Function,
    resolve: Function,
    reject: Function,
}

impl Job {
    fn cancel(self) {
        let error = Error::new("Transfer scheduler is closed.");
        let _ = self.reject.call1(&JsValue::UNDEFINED, &error);
    }

    async fn run(&self) -> Result<(JsValue, f64), JsValue> {
        let stage = self.request.stage();
        if let Some(log) = &self.log {
            wait(log.start(stage)).await?;
        }
        let result = self.send().await;
        if let Some(log) = &self.log {
            log.finish_stage(stage, result.is_ok())?;
        }
        result
    }

    async fn send(&self) -> Result<(JsValue, f64), JsValue> {
        let promise = self.work.call0(&JsValue::UNDEFINED)?;
        let response = JsFuture::from(Promise::resolve(&promise)).await?;
        let status = get(&response, "status")?.as_f64().and_then(status_code);
        match self.request {
            Request::Upload(size) => {
                if let Some(bytes) = status.and_then(|code| transfer::uploaded_bytes(code, size)) {
                    return Ok((JsValue::UNDEFINED, bytes));
                }
            }
            Request::Download if status.is_some_and(transfer::download_succeeded) => {
                let buffer = get(&response, "arrayBuffer")?
                    .dyn_into::<ArrayBuffer>()
                    .map_err(|_| {
                        Error::new("blob download response did not include an ArrayBuffer body")
                    })?;
                let bytes = DownloadBytes::new(&buffer)?;
                let size = f64::from(bytes.byte_length());
                return Ok((bytes.into(), size));
            }
            Request::Download => {}
        }
        Err(self
            .failure
            .call2(&JsValue::UNDEFINED, &self.request.stage().into(), &response)?)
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
                match job.run().await {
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
pub struct BlobTransfers {
    failure: Function,
    state: Rc<RefCell<State>>,
    closing: OnceCell<Promise>,
}

impl BlobTransfers {
    fn submit(&self, request: Request, work: Function, log: Option<Transfer>) -> Promise {
        let direction = request.direction();
        Promise::new(&mut |resolve, reject| {
            let job = Job {
                request,
                failure: self.failure.clone(),
                log: log.clone(),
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
    pub fn new(
        #[wasm_bindgen(
            unchecked_param_type = "(direction: 'upload' | 'download', response: import('@synch/sync-transport/http').HttpResponseLike) => Error"
        )]
        failure: Function,
    ) -> Self {
        Self {
            failure,
            state: Default::default(),
            closing: Default::default(),
        }
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<void>")]
    pub fn upload(
        &self,
        size: f64,
        #[wasm_bindgen(
            unchecked_param_type = "() => Promise<import('@synch/sync-transport/http').HttpResponseLike>"
        )]
        work: Function,
        log: Option<Transfer>,
    ) -> Promise {
        self.submit(Request::Upload(size), work, log)
    }

    #[wasm_bindgen(unchecked_return_type = "Promise<Uint8Array>")]
    pub fn download(
        &self,
        #[wasm_bindgen(
            unchecked_param_type = "() => Promise<import('@synch/sync-transport/http').HttpResponseLike>"
        )]
        work: Function,
        log: Option<Transfer>,
    ) -> Promise {
        self.submit(Request::Download, work, log)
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
