//! Synchronous IPC makes each server operation atomic relative to the virtual
//! clock. Reuse the interpreter across seeds, never the vault or its clock.
use crate::{Error, Result, clock::Clock};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::{
    cell::RefCell,
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, Receiver, Sender},
    thread,
    time::{Duration, Instant},
};
use sync_protocol::transport::v3::{self as http, Reply};

struct Worker {
    child: Child,
    requests: Option<Sender<Value>>,
    replies: Receiver<std::result::Result<Value, String>>,
}
thread_local! {
    static IDLE: RefCell<Option<Worker>> = const { RefCell::new(None) };
}

impl Worker {
    fn start() -> Result<Self> {
        // pnpm scripts already provide the workspace PATH. Avoid booting a
        // second package manager for each isolated nextest process.
        let mut command = if std::env::var("npm_config_user_agent")
            .is_ok_and(|agent| agent.starts_with("pnpm/"))
        {
            Command::new("bun")
        } else {
            let mut pnpm = Command::new("pnpm");
            pnpm.args(["exec", "bun"]);
            pnpm
        };
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = command
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../apps/api"))
            .args(["--no-env-file", "test/simulation/server.ts"])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| Error::Worker(format!("start Bun API: {e}")))?;
        let mut output = BufReader::new(child.stdout.take().unwrap());
        let mut input = child.stdin.take().unwrap();
        let (requests, queue) = mpsc::channel();
        let (responses, replies) = mpsc::channel();
        // Put both pipe operations behind a real deadline. Virtual time
        // cannot advance while the scheduler is waiting for the server.
        thread::spawn(move || {
            for request in queue {
                let mut exchange = || -> std::result::Result<Value, String> {
                    writeln!(input, "{request}").map_err(|e| format!("write to Bun: {e}"))?;
                    let mut line = String::new();
                    if output.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
                        return Err("server exited before replying".into());
                    }
                    serde_json::from_str(&line).map_err(|e| format!("invalid Bun reply: {e}"))
                };
                if responses.send(exchange()).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            child,
            requests: Some(requests),
            replies,
        })
    }

    fn call(&self, request: Value) -> Result<Value> {
        self.requests
            .as_ref()
            .unwrap()
            .send(request)
            .map_err(|_| Error::Worker("closed".into()))?;
        self.replies
            .recv_timeout(Duration::from_secs(30))
            .map_err(|e| Error::Worker(e.to_string()))?
            .map_err(Error::Worker)
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        // EOF allows Bun to dispose the engine and delete its temp DB.
        self.requests.take();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        #[cfg(unix)]
        {
            use rustix::process::{Pid, Signal, kill_process_group};
            let _ = kill_process_group(Pid::from_child(&self.child), Signal::KILL);
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub(crate) struct Server {
    worker: RefCell<Option<Worker>>,
    #[cfg(feature = "correctness")]
    serving: std::cell::Cell<bool>,
    clock: Clock,
}

impl Drop for Server {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            IDLE.with(|slot| slot.replace(Some(worker)));
        }
    }
}

impl Server {
    pub fn open(clock: Clock) -> Result<Self> {
        let worker = IDLE
            .with(|slot| slot.take())
            .map_or_else(Worker::start, Ok)?;
        if worker.call(json!({"op":"reset"}))? != true {
            return Err(Error::Worker("failed to initialize isolated vault".into()));
        }
        Ok(Self {
            worker: RefCell::new(Some(worker)),
            #[cfg(feature = "correctness")]
            serving: Default::default(),
            clock,
        })
    }

    #[cfg(feature = "correctness")]
    pub fn begin_v3(&self) {
        self.serving.set(true);
    }

    #[cfg(feature = "correctness")]
    pub fn load_snapshot(&self, files: Vec<Value>) -> Result<()> {
        if self.serving.replace(true) {
            return Err("Cannot replace an active vault".into());
        }
        let worker = self.worker.borrow();
        let worker = worker.as_ref().ok_or("server unavailable")?;
        if worker.call(json!({"op":"reset","snapshot":files}))? != true {
            return Err("Failed to open the legacy snapshot".into());
        }
        Ok(())
    }

    pub fn call(&self, peer: u64, mut request: Value) -> Result<Value> {
        #[cfg(feature = "correctness")]
        self.begin_v3();
        request["now"] = json!(self.clock.now() as u64 + 1);
        request["peer"] = json!(format!("peer-{peer}"));
        let mut worker = self.worker.borrow_mut();
        let mut span = self.clock.span(crate::trace::Kind::ApiIpc);
        let start = Instant::now();
        let active = span.check(worker.as_mut().ok_or_else(|| "server unavailable".into()))?;
        let result = active.call(request);
        self.clock.record_ipc(start.elapsed());
        let result = span.check(result);
        span.complete(0);
        if result.is_err() {
            worker.take();
        }
        result
    }

    pub fn heads(&self) -> Result<Vec<Value>> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Snapshot {
            target_cursor: u64,
            entries: Vec<Value>,
            has_more: bool,
            next_after: Option<sync_runtime::execution::listing::After>,
        }

        // Verify a single server snapshot even for scans larger than a page.
        let mut heads = Vec::new();
        let mut target = None;
        let mut after: Option<sync_runtime::execution::listing::After> = None;
        loop {
            let reply = self.call(
                1,
                json!({"op":"list","data":{
                    "sinceCursor":0,"after":after,"targetCursor":target,"limit":500
                }}),
            )?;
            let page: Snapshot = serde_json::from_value(reply).map_err(|e| e.to_string())?;
            if *target.get_or_insert(page.target_cursor) != page.target_cursor {
                return Err("Server snapshot changed during verification".into());
            }
            heads.extend(page.entries);
            if !page.has_more {
                return Ok(heads);
            }
            let next = page.next_after.ok_or("Missing server continuation")?;
            if !(1..=page.target_cursor).contains(&next.updated_seq)
                || after.as_ref().is_some_and(|previous| {
                    (next.updated_seq, &next.entry_id) <= (previous.updated_seq, &previous.entry_id)
                })
            {
                return Err("Invalid server continuation".into());
            }
            after = Some(next);
        }
    }

    pub fn http(
        &self,
        peer: u64,
        req: &http::Request,
        body: Option<&Vec<u8>>,
    ) -> Result<(u16, Reply<Vec<u8>>)> {
        let path = req
            .path()
            .strip_prefix("/v1/sync")
            .ok_or("unexpected API path")?;
        let mut result = self.call(peer,json!({"op":"http","path":path,"method":req.method(),
            "headers":req.headers(),"body":body.map(|data|STANDARD.encode(data)), "json":req.json_body()}))?;
        let status = result["status"].as_u64().ok_or("missing HTTP status")? as u16;
        if !(200..300).contains(&status) {
            return Err(Error::Http(
                result["json"]["error"]
                    .as_str()
                    .unwrap_or("unexpected HTTP error")
                    .into(),
            ));
        }
        let reply = if status == 204 {
            Reply::Empty
        } else if let Some(bytes) = result["body"].as_str() {
            // Base64 decoding can leave space for padding. A whole-file
            // grant covers exactly the ciphertext length, including capacity.
            let data = STANDARD.decode(bytes).map_err(|e| e.to_string())?;
            Reply::Ciphertext(data.into_boxed_slice().into_vec())
        } else {
            Reply::Json(result["json"].take())
        };
        Ok((status, reply))
    }
}
