//! One pair of upload/download lanes per runtime. A queued job owns its
//! request and selection guard until completion, even if its caller goes away.
use crate::{
    crypto::JsBytes,
    platform::{Transfer, bytes, wait},
    reply::Reply,
};
use js_sys::Error;
use std::{cell::RefCell, pin::Pin, rc::Rc};
use sync_runtime::transfer::{self, Direction, Transfers};
use wasm_bindgen::prelude::*;
use wasm_bindgen_futures::spawn_local;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace=performance)]
    fn now() -> f64;
    #[wasm_bindgen(method,catch,js_name=end)]
    fn finish_stage(this: &Transfer, stage: &str, ok: bool) -> Result<(), JsValue>;
}

fn status_code(value: f64) -> Option<u16> {
    let code = value as u16;
    (f64::from(code) == value).then_some(code)
}
pub(crate) fn status(error: &JsValue) -> Option<u16> {
    crate::platform::get(error, "status")
        .ok()?
        .as_f64()
        .and_then(status_code)
}
fn congested(error: &JsValue) -> bool {
    // A rejected request can carry any JS value. Never mask the original failure.
    let field = |key| crate::platform::get(error, key).ok();
    let status = status(error);
    let name = field("name").and_then(|value| value.as_string());
    let code = field("code").and_then(|value| value.as_string());
    transfer::congested(status, name.as_deref(), code.as_deref())
}

// Only HTTP upload rejections can become quota or size decisions. A thrown
// host error with a similar status must retain its original identity.
enum Failure {
    Upload(JsValue),
    Host(JsValue),
}
impl From<JsValue> for Failure {
    fn from(value: JsValue) -> Self {
        Self::Host(value)
    }
}
impl Failure {
    fn value(&self) -> &JsValue {
        match self {
            Self::Upload(e) | Self::Host(e) => e,
        }
    }
}
type ResultBytes = Result<(JsValue, f64), Failure>;
struct Job {
    work: Pin<Box<dyn Future<Output = ResultBytes>>>,
    reply: Rc<Reply<Result<JsValue, Failure>>>,
}
impl Job {
    fn cancel(self) {
        self.reply.settle(Err(Failure::Host(
            Error::new("Transfer scheduler is closed.").into(),
        )));
    }
}

#[derive(Default)]
struct State {
    queue: Transfers<Job>,
    drained: Option<Rc<Reply<()>>>,
}
#[derive(Clone, Default)]
pub(crate) struct BlobTransfers(Rc<RefCell<State>>);

impl BlobTransfers {
    fn start(&self, direction: Direction, jobs: Vec<Job>) {
        for job in jobs {
            let transfers = self.clone();
            let started = now();
            spawn_local(async move {
                let result = job.work.await;
                let time = now();
                match &result {
                    Ok((_, size)) => {
                        transfers
                            .0
                            .borrow_mut()
                            .queue
                            .succeeded(direction, *size, time - started)
                    }
                    Err(error) => {
                        let overloaded = congested(error.value());
                        transfers
                            .0
                            .borrow_mut()
                            .queue
                            .failed(direction, time, overloaded);
                    }
                }
                job.reply.settle(result.map(|(value, _)| value));
                // Let the caller react to completion before admitting another job.
                spawn_local(async move {
                    let time = now();
                    let ready = transfers.0.borrow_mut().queue.release(direction, time);
                    transfers.start(direction, ready);
                    let done = {
                        let mut state = transfers.0.borrow_mut();
                        if state.queue.drained() {
                            state.drained.take()
                        } else {
                            None
                        }
                    };
                    if let Some(done) = done {
                        done.settle(())
                    }
                });
            });
        }
    }

    async fn submit(
        &self,
        direction: Direction,
        log: Option<Transfer>,
        work: impl Future<Output = ResultBytes> + 'static,
    ) -> Result<JsValue, Failure> {
        let reply = Rc::new(Reply::default());
        let job = Job {
            reply: reply.clone(),
            work: Box::pin(async move {
                let stage = match direction {
                    Direction::Upload => "upload",
                    Direction::Download => "download",
                };
                if let Some(log) = &log {
                    wait(log.start(stage)).await?;
                }
                let result = work.await;
                if let Some(log) = &log {
                    log.finish_stage(stage, result.is_ok())?;
                }
                result
            }),
        };
        let time = now();
        let ready = self.0.borrow_mut().queue.submit(direction, job, time);
        match ready {
            Ok(jobs) => self.start(direction, jobs),
            Err(job) => job.cancel(),
        }
        reply.wait().await
    }

    pub(crate) async fn download(
        &self,
        log: Option<Transfer>,
        work: impl Future<Output = Result<JsValue, JsValue>> + 'static,
    ) -> Result<JsBytes, JsValue> {
        let value = self
            .submit(Direction::Download, log, async move {
                let bytes = bytes(work.await?)?.0;
                let size = f64::from(bytes.byte_length());
                Ok((bytes.into(), size))
            })
            .await
            .map_err(|e| e.value().clone())?;
        Ok(JsBytes(value.unchecked_into()))
    }

    pub(crate) async fn upload(
        &self,
        log: Transfer,
        size: f64,
        work: impl Future<Output = Result<JsValue, JsValue>> + 'static,
    ) -> Result<Option<JsValue>, JsValue> {
        let result = self
            .submit(Direction::Upload, Some(log), async move {
                let response = work.await?;
                let transferred = if response.is_undefined() {
                    size
                } else if let Some(bytes) =
                    status(&response).and_then(transfer::rejected_upload_bytes)
                {
                    bytes
                } else {
                    return Err(Failure::Upload(response));
                };
                Ok((JsValue::UNDEFINED, transferred))
            })
            .await;
        match result {
            Ok(_) => Ok(None),
            Err(Failure::Upload(error)) => Ok(Some(error)),
            Err(Failure::Host(error)) => Err(error),
        }
    }

    // SyncRuntime publishes one disposal promise before calling this once.
    pub(crate) fn close(&self) -> impl Future<Output = ()> + use<> {
        let done = Rc::new(Reply::default());
        let (queued, waiting) = {
            let mut state = self.0.borrow_mut();
            let queued = state.queue.close();
            let waiting = !state.queue.drained();
            if waiting {
                state.drained = Some(done.clone());
            }
            (queued, waiting)
        };
        for job in queued {
            job.cancel();
        }
        async move {
            if waiting {
                done.wait().await;
            }
        }
    }
}
