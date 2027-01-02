//! Per-invocation opt-in. Only the writer thread can touch trace SQLite.
//! The local executor hands off sealed frames without waiting for disk.
mod store;

use crate::{Error, LocalTasks, Result, app_data::Replica, socket::Socket, store::Store};
use std::{
    cell::RefCell,
    collections::VecDeque,
    path::PathBuf,
    rc::Rc,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use store::{Fence, History};
use sync_runtime::SyncRuntime;
use sync_trace::archive::{Archive, Platform, Signal, Stream};
use sync_trace::{HostEvent, Startup};
use tokio::sync::watch;
use uuid::Uuid;

const PENDING: usize = 12;
const SHUTDOWN: Duration = Duration::from_millis(250);
const SEAL_AFTER: Duration = Duration::from_secs(30);

impl Replica {
    pub fn export_trace(&self) -> Result<Vec<u8>> {
        if !self.state_dir().join("trace.sqlite").try_exists()? {
            return Archive::default()
                .finish()
                .map_err(|_| "Invalid empty trace".into());
        }
        History::open(self.state_dir())?.export()
    }

    pub fn clear_trace(&self) -> Result<()> {
        History::open(self.state_dir())?.clear()
    }
}

#[derive(Default)]
struct Queue {
    frames: Mutex<VecDeque<(Fence, Vec<u8>)>>,
    lost: AtomicBool,
    closed: AtomicBool,
}

impl Queue {
    fn send(&self, fence: Fence, bytes: Vec<u8>) {
        let Ok(mut frames) = self.frames.try_lock() else {
            self.lost.store(true, Ordering::Relaxed);
            return;
        };
        if frames.len() == PENDING {
            frames.pop_front();
            self.lost.store(true, Ordering::Relaxed);
        }
        frames.push_back((fence, bytes));
    }

    fn write(
        &self,
        path: PathBuf,
        marker: PathBuf,
        changes: watch::Sender<Fence>,
        initial: mpsc::Sender<Fence>,
    ) -> Result<()> {
        let mut current = store::generation(&path)?;
        if current != [0; 16] {
            changes.send_replace(current);
        }
        // Startup can fail before the executor ever polls the pump.
        let _ = initial.send(current);
        store::mark(&marker)?;
        let mut history = History::open(&path)?;
        loop {
            let closed = self.closed.load(Ordering::Acquire);
            let next = self.frames.lock().unwrap().pop_front();
            if let Some((fence, data)) = next {
                if fence != current {
                    self.lost.store(true, Ordering::Relaxed);
                    continue;
                }
                // SQLite retries transient locks for a bounded period. A
                // generation change, unlike a failed disk, starts a new stream.
                if let Err(error) = history.append(fence, &data) {
                    let latest = store::generation(&path)?;
                    if latest == fence {
                        return Err(error);
                    }
                    current = latest;
                    changes.send_replace(current);
                    self.lost.store(true, Ordering::Relaxed);
                }
            } else if closed {
                return Ok(());
            } else {
                thread::park();
            }
        }
    }
}

type Engine = Rc<SyncRuntime<Socket, Store>>;

struct Pump {
    engine: Engine,
    client: [u32; 3],
    active: RefCell<(Fence, Stream)>,
    queue: Arc<Queue>,
    worker: thread::Thread,
}

fn start(engine: &Engine, client: [u32; 3]) -> Result<Stream> {
    let manifest = sync_runtime::driver::trace::manifest(
        *Uuid::new_v4().as_bytes(),
        client,
        Platform::Cli,
        engine.active_protocol(),
    );
    engine.set_recording(true);
    engine
        .trace_observer()
        .stream(manifest)
        .ok_or_else(|| "Could not start trace".into())
}

impl Pump {
    fn rotate(&self, fence: Fence, marker: Startup) {
        if self.active.borrow().0 == fence {
            return;
        }
        if let Ok(stream) = start(&self.engine, self.client) {
            self.active.replace((fence, stream));
            self.engine
                .trace_observer()
                .observe(HostEvent::Startup(marker));
        }
    }

    fn drain(&self) {
        let (fence, stream) = &*self.active.borrow();
        while let Some(bytes) = stream.take() {
            self.queue.send(*fence, bytes);
        }
        self.worker.unpark();
    }

    async fn run(self: Rc<Self>, mut changes: watch::Receiver<Fence>) {
        let mut dirty = false;
        loop {
            let stream = self.active.borrow().1.clone();
            tokio::select! {
                biased;
                result = changes.changed() => {
                    if result.is_err() { return; }
                    self.rotate(*changes.borrow_and_update(), Startup::RecordingResumed);
                    dirty = false;
                }
                signal = stream.signal() => {
                    match signal {
                        Signal::Closed => return,
                        Signal::Ready => { self.drain(); dirty = false; }
                        Signal::Dirty => dirty = true,
                    }
                }
                _ = tokio::time::sleep(SEAL_AFTER), if dirty => {
                    stream.seal();
                    dirty = false;
                }
            }
        }
    }
}

/// The host starts this before opening the vault. The worker owns all
/// trace filesystem access. Until its generation arrives, frames are
/// acceptable only to a never-cleared store (the all-zero fence).
pub struct Recording {
    pump: Rc<Pump>,
    initial: mpsc::Receiver<Fence>,
    finished: mpsc::Receiver<bool>,
    changes: Option<watch::Receiver<Fence>>,
}

impl Recording {
    pub fn open(replica: &Replica, client: [u32; 3]) -> Result<Self> {
        let path = replica.state_dir().to_owned();
        let marker = replica.trace_marker();
        let queue = Arc::new(Queue::default());
        let work = queue.clone();
        let (done, finished) = mpsc::sync_channel(1);
        let (ready, initial) = mpsc::channel();
        let (changes, receiver) = watch::channel([0; 16]);
        let engine = Engine::default();
        let stream = start(&engine, client)?;
        let thread = thread::Builder::new()
            .name("sync-trace".into())
            .spawn(move || {
                let saved = work.write(path, marker, changes, ready).is_ok();
                if !saved {
                    eprintln!(
                        "Local trace storage unavailable. Continuing sync without saving logs."
                    );
                }
                let _ = done.send(saved);
            })?;
        let pump = Rc::new(Pump {
            engine,
            client,
            active: RefCell::new(([0; 16], stream)),
            queue,
            worker: thread.thread().clone(),
        });
        let trace = Self {
            pump,
            initial,
            finished,
            changes: Some(receiver),
        };
        trace.startup(Startup::Opening);
        Ok(trace)
    }

    pub(crate) fn attach(&mut self, tasks: &LocalTasks<Error>) -> Engine {
        if let Some(mut changes) = self.changes.take() {
            self.pump
                .rotate(*changes.borrow_and_update(), Startup::Opening);
            tasks.spawn(self.pump.clone().run(changes));
        }
        self.pump.engine.clone()
    }

    pub fn startup(&self, stage: Startup) {
        self.pump
            .engine
            .trace_observer()
            .observe(HostEvent::Startup(stage));
    }

    // A synchronous startup failure can return before the worker announces
    // a previous clear. Report only the current failure in a new session.
    // Never relabel old frames or follow a later concurrent clear.
    fn report_early_failure(&self, initial: Fence) {
        if initial == [0; 16] || self.pump.active.borrow().0 != [0; 16] {
            return;
        }
        let tail = self.pump.engine.trace_observer().recent(0, 2);
        let Some(sync_trace::Event::Host(HostEvent::Startup(
            failure @ (Startup::StoreFailed | Startup::EngineFailed),
        ))) = tail.last().map(|r| r.event)
        else {
            return;
        };
        self.pump.rotate(initial, Startup::Opening);
        if failure == Startup::EngineFailed
            && tail.first().is_some_and(|r| {
                r.event == sync_trace::Event::Host(HostEvent::Startup(Startup::RecoveryFailed))
            })
        {
            self.startup(Startup::Recovering);
            self.startup(Startup::RecoveryFailed);
        }
        self.startup(failure);
    }

    fn stop(&self) {
        if self.pump.queue.closed.load(Ordering::Acquire) {
            return;
        }
        self.pump.engine.set_recording(false);
        self.pump.drain();
        self.pump.queue.closed.store(true, Ordering::Release);
        self.pump.worker.unpark();
    }

    /// Only after the command has returned. No wait inside the executor.
    pub fn finish(self) -> bool {
        let started = std::time::Instant::now();
        let Ok(initial) = self.initial.recv_timeout(SHUTDOWN) else {
            return false;
        };
        self.report_early_failure(initial);
        self.stop();
        self.finished
            .recv_timeout(SHUTDOWN.saturating_sub(started.elapsed()))
            == Ok(true)
            && !self.pump.active.borrow().1.dropped()
            && !self.pump.queue.lost.load(Ordering::Relaxed)
    }
}
impl Drop for Recording {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opt_in_produces_an_offline_export_outside_the_replica() {
        let dir = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = crate::app_data::AppData::at(dir.path()).unwrap();
        let (replica, _) = data.connect(vault.path(), "server", "remote").unwrap();
        assert!(!replica.state_dir().join("trace.sqlite").exists());
        let recording = Recording::open(&replica, [1, 2, 3]).unwrap();
        recording.startup(Startup::StoreFailed);
        assert!(recording.finish());
        let bytes = replica.export_trace().unwrap();
        assert!(!vault.path().join("trace.sqlite").exists());
        let mut seen = vec![];
        sync_trace::archive::visit(&bytes, |s, durable| {
            assert!(durable && s.closed);
            assert_eq!(s.manifest.client, [1, 2, 3]);
            seen.extend(s.trace.records.iter().map(|r| r.event));
        })
        .unwrap();
        assert_eq!(
            seen,
            [Startup::Opening, Startup::StoreFailed]
                .map(|event| sync_trace::Event::Host(HostEvent::Startup(event)))
        );
    }

    #[test]
    fn a_new_invocation_reports_a_store_failure_after_a_clear() {
        let dir = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = crate::app_data::AppData::at(dir.path()).unwrap();
        let (replica, _) = data.connect(vault.path(), "server", "remote").unwrap();
        replica.clear_trace().unwrap();
        let recording = Recording::open(&replica, [1, 2, 3]).unwrap();
        recording.startup(Startup::StoreFailed);
        assert!(recording.finish());
        let mut events = vec![];
        sync_trace::archive::visit(&replica.export_trace().unwrap(), |s, durable| {
            assert!(durable && s.closed);
            events.extend(s.trace.records.iter().map(|r| r.event));
        })
        .unwrap();
        assert_eq!(
            events,
            [Startup::Opening, Startup::StoreFailed]
                .map(|s| sync_trace::Event::Host(HostEvent::Startup(s)))
        );
    }

    #[test]
    fn a_startup_failure_before_the_executor_polls_the_initial_fence_survives() {
        let dir = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = crate::app_data::AppData::at(dir.path()).unwrap();
        let (replica, _) = data.connect(vault.path(), "server", "remote").unwrap();
        for recovery in [false, true] {
            replica.clear_trace().unwrap();
            let mut recording = Recording::open(&replica, [1, 2, 3]).unwrap();
            // Simulate attach before the worker publishes the initial fence
            // and an immediate failure before the pump gets its first poll.
            let _changes = recording.changes.take().unwrap();
            let mut expected = vec![Startup::Opening];
            if recovery {
                for stage in [Startup::Recovering, Startup::RecoveryFailed] {
                    recording
                        .pump
                        .engine
                        .trace_observer()
                        .observe(HostEvent::Startup(stage));
                    expected.push(stage);
                }
            }
            recording.startup(Startup::EngineFailed);
            expected.push(Startup::EngineFailed);
            assert!(recording.finish());
            let mut events = vec![];
            sync_trace::archive::visit(&replica.export_trace().unwrap(), |s, durable| {
                assert!(durable && s.closed);
                for record in &s.trace.records {
                    let sync_trace::Event::Host(HostEvent::Startup(stage)) = record.event else {
                        panic!()
                    };
                    events.push(stage);
                }
            })
            .unwrap();
            assert_eq!(events, expected);
        }
    }

    #[tokio::test]
    async fn clear_during_recording_rotates_the_producer_and_discards_old_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let vault = tempfile::tempdir().unwrap();
        let data = crate::app_data::AppData::at(dir.path()).unwrap();
        let (replica, _) = data.connect(vault.path(), "server", "remote").unwrap();
        let mut recording = Recording::open(&replica, [1, 0, 0]).unwrap();
        let engine = recording.pump.engine.clone();
        let original = engine.trace_observer();
        let changes = recording.changes.take().unwrap();
        let pump = recording.pump.clone();
        let test = async {
            replica.clear_trace().unwrap();
            original.seal();
            while original.is_enabled() {
                tokio::task::yield_now().await;
            }
            recording.startup(Startup::Ready);
        };
        tokio::time::timeout(Duration::from_secs(3), async {
            tokio::select! {
                _ = pump.run(changes) => panic!("writer exited during clear"),
                _ = test => (),
            }
        })
        .await
        .unwrap();
        recording.finish();
        let mut events = vec![];
        sync_trace::archive::visit(&replica.export_trace().unwrap(), |s, _| {
            events.extend(s.trace.records.iter().map(|r| r.event));
        })
        .unwrap();
        assert_eq!(
            events,
            [Startup::RecordingResumed, Startup::Ready]
                .map(|event| sync_trace::Event::Host(HostEvent::Startup(event)))
        );
    }

    #[test]
    fn blocked_writer_keeps_the_newest_frames_without_waiting() {
        let queue = Queue::default();
        for x in 0..50 {
            queue.send([0; 16], vec![x]);
        }
        let frames = queue.frames.lock().unwrap();
        assert_eq!(frames.len(), PENDING);
        assert_eq!(frames.front().unwrap().1, &[50 - PENDING as u8]);
        assert_eq!(frames.back().unwrap().1, &[49]);
        queue.send([0; 16], vec![50]);
        assert!(queue.lost.load(Ordering::Relaxed));
    }
}
