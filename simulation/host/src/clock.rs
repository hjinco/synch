//! Single-threaded discrete-event clock. Drive ready work to quiescence before
//! advancing all active transfers to the next timer, rate change or completion.
#[cfg(feature = "correctness")]
use crate::replay::events::{Event, Recording};
mod disk;
mod server;
use server::Server;
pub use server::{ServerModel, ServerStats};
mod memory;
use memory::Memory;
pub use memory::{MemoryModel, MemoryStats};
mod queue;
use crate::trace::{Kind, Phase, Trace};
use disk::Disk;
pub use disk::DiskModel;
use std::{
    cell::RefCell,
    collections::BTreeMap,
    future::poll_fn,
    pin::Pin,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    task::{Context, Poll, Wake, Waker},
};

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Link {
    pub after_ms: u64,
    pub upload: u64,
    pub download: u64,
    #[serde(default)]
    pub offline: bool,
    #[serde(default)]
    pub rtt_ms: Option<f64>,
}

#[derive(Clone, Debug, Default, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Environment {
    pub rtt_ms: f64,
    pub links: Vec<Link>,
    pub stat_ms: f64,
    pub read_ms: f64,
    pub write_ms: f64,
    pub disk_bytes_per_second: u64,
    #[serde(default)]
    pub seed: u32,
    #[serde(default)]
    pub jitter_ms: f64,
    #[serde(default)]
    pub disk_model: Option<DiskModel>,
    #[serde(default)]
    pub memory: Option<MemoryModel>,
    #[serde(default)]
    pub server: Option<ServerModel>,
}

impl Environment {
    pub fn validate(&self) -> crate::Result<()> {
        if !self.links.first().is_some_and(|l| l.after_ms == 0)
            || self.links.len() > 256
            || self
                .links
                .windows(2)
                .any(|pair| pair[0].after_ms >= pair[1].after_ms)
            || self.links.last().is_some_and(|l| l.offline)
            || self.links.iter().any(|l| {
                l.upload == 0
                    || l.download == 0
                    || l.rtt_ms.is_some_and(|ms| !ms.is_finite() || ms < 0.)
            })
            || self.disk_bytes_per_second == 0
            || self.memory.is_some_and(|m| !m.valid())
            || self.server.is_some_and(|s| !s.valid())
            || self.disk_model.as_ref().is_some_and(|disk| !disk.valid())
            || [
                self.rtt_ms,
                self.read_ms,
                self.write_ms,
                self.stat_ms,
                self.jitter_ms,
            ]
            .iter()
            .any(|x| !x.is_finite() || *x < 0.)
        {
            return Err("Invalid simulation environment".into());
        }
        Ok(())
    }
}

#[derive(Clone, Copy)]
#[cfg_attr(
    feature = "correctness",
    derive(Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)
)]
#[cfg_attr(feature = "correctness", serde(rename_all = "kebab-case"))]
pub enum Lane {
    Timer,
    Upload,
    Download,
    Disk,
    Latency,
}

/// Payload bytes that actually crossed the modeled link, including the
/// transmitted portion of a cancelled batch. Control JSON is separate.
#[derive(Clone, Copy, Default)]
pub struct BodyTraffic {
    pub uploaded: u64,
    pub downloaded: u64,
}

struct Job {
    lane: Lane,
    #[cfg(feature = "correctness")]
    not_before: f64,
    remaining: f64,
    waiter: Waker,
}

struct Timeline {
    time: f64,
    epoch: f64,
    next: u64,
    jitter: u64,
    jobs: BTreeMap<u64, Job>,
    bodies: BodyTraffic,
    cleanup: Vec<Pin<Box<dyn Future<Output = ()>>>>,
    environment: Environment,
    disk: Option<Rc<Disk>>,
    memory: Option<Rc<Memory>>,
    server: Option<Rc<Server>>,
    api_ms: f64,
    trace: Option<Trace>,
    #[cfg(feature = "correctness")]
    controller: Option<crate::control::Controller>,
    #[cfg(feature = "correctness")]
    recording: Option<Recording>,
}

impl Timeline {
    fn link_index(&self) -> usize {
        self.environment
            .links
            .partition_point(|step| self.epoch + step.after_ms as f64 <= self.time)
            - 1
    }

    // SplitMix64 is only a deterministic source of scheduling noise. The
    // encryption key and nonces always come from the platform crypto API.
    fn latency(&mut self) -> f64 {
        let link = &self.environment.links[self.link_index()];
        let base = link.rtt_ms.unwrap_or(self.environment.rtt_ms);
        if self.environment.jitter_ms == 0. {
            return base;
        }
        self.jitter = self.jitter.wrapping_add(0x9e3779b97f4a7c15);
        let mut n = self.jitter;
        n = (n ^ (n >> 30)).wrapping_mul(0xbf58476d1ce4e5b9);
        n = (n ^ (n >> 27)).wrapping_mul(0x94d049bb133111eb);
        let unit = ((n ^ (n >> 31)) >> 11) as f64 / (1u64 << 53) as f64;
        base + unit * self.environment.jitter_ms
    }

    fn advance(&mut self) -> Vec<Waker> {
        assert!(
            !self.jobs.is_empty(),
            "simulation deadlock: no runnable work or pending I/O"
        );
        // Correctness runs can delay any in-flight I/O independently. The
        // benchmark keeps its bandwidth model and completes ties together.
        #[cfg(feature = "correctness")]
        if let Some(controller) = &self.controller {
            // Disk and network tickets can race in any order. A registered
            // application timer can compete only once its deadline arrives.
            let earliest = self
                .jobs
                .values()
                .map(|job| job.not_before)
                .fold(f64::INFINITY, f64::min);
            self.time = (self.time + 1.).max(earliest);
            let ready: Vec<_> = self
                .jobs
                .iter()
                .filter_map(|(&id, job)| (job.not_before <= self.time).then_some(id))
                .collect();
            let id = if ready.len() == 1 {
                ready[0]
            } else {
                controller.choose(&ready)
            };
            if let Some(log) = &self.recording {
                log.push(Event::Grant(id));
            }
            return vec![self.jobs.remove(&id).unwrap().waiter];
        }
        let index = self.link_index();
        let link = &self.environment.links[index];
        let mut rates = [
            1.,
            link.upload as f64,
            link.download as f64,
            self.environment.disk_bytes_per_second as f64,
            1.,
        ];
        let mut counts = [0u32; 5];
        for job in self.jobs.values() {
            counts[job.lane as usize] += 1;
        }
        for i in 1..Lane::Latency as usize {
            rates[i] /= 1000. * f64::from(counts[i].max(1));
        }
        if link.offline {
            for lane in [Lane::Latency, Lane::Upload, Lane::Download] {
                rates[lane as usize] = 0.;
            }
        }
        let next_rate = self
            .environment
            .links
            .get(index + 1)
            .map(|s| self.epoch + s.after_ms as f64);
        let completion = self
            .jobs
            .values()
            .map(|job| job.remaining / rates[job.lane as usize])
            .fold(f64::INFINITY, f64::min);
        let until = next_rate
            .unwrap_or(f64::INFINITY)
            .min(self.time + completion);
        let delta = until - self.time;
        assert!(delta.is_finite() && delta >= 0.);
        self.time = until;
        let mut ready = Vec::new();
        self.jobs.retain(|_, job| {
            let rate = rates[job.lane as usize];
            // Complete ties together, including rounding to the same clock tick.
            if job.remaining / rate <= delta + 1e-8 {
                ready.push(job.waiter.clone());
                false
            } else {
                job.remaining -= delta * rate;
                true
            }
        });
        ready
    }
}

#[derive(Clone)]
pub struct Clock(
    Rc<RefCell<Timeline>>,
    pub(crate) Rc<crate::fault::Faults>,
    #[cfg(feature = "correctness")] u64,
);

struct Ready(AtomicBool);
impl Wake for Ready {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct Ticket {
    clock: Clock,
    id: u64,
    body: Option<(Lane, usize)>,
    #[cfg(feature = "correctness")]
    delivered: bool,
}

impl Drop for Ticket {
    fn drop(&mut self) {
        let mut timeline = self.clock.0.borrow_mut();
        let job = timeline.jobs.remove(&self.id);
        #[cfg(feature = "correctness")]
        if let Some(log) = &timeline.recording {
            log.push(if self.delivered {
                Event::Delivered(self.id)
            } else {
                Event::Cancelled(self.id)
            });
        }
        if let Some((lane, size)) = self.body {
            // A completed job may already be off the queue when a sibling
            // interrupts the session before this future is polled again.
            let remaining = job.map_or(0., |job| job.remaining);
            let sent = (size as f64 - remaining).round() as u64;
            match lane {
                Lane::Upload => timeline.bodies.uploaded += sent,
                Lane::Download => timeline.bodies.downloaded += sent,
                _ => unreachable!(),
            }
        }
    }
}

impl Clock {
    pub fn new(environment: &Environment) -> Self {
        Self(
            Rc::new(RefCell::new(Timeline {
                time: 0.,
                epoch: 0.,
                next: 0,
                jitter: u64::from(environment.seed),
                jobs: BTreeMap::new(),
                bodies: BodyTraffic::default(),
                cleanup: Vec::new(),
                environment: environment.clone(),
                disk: environment.disk_model.clone().map(Disk::new).map(Rc::new),
                trace: None,
                memory: None,
                server: environment.server.map(Server::new).map(Rc::new),
                api_ms: 0.,
                #[cfg(feature = "correctness")]
                controller: None,
                #[cfg(feature = "correctness")]
                recording: None,
            })),
            Default::default(),
            #[cfg(feature = "correctness")]
            0,
        )
    }

    pub(crate) fn peer(&self, _peer: u64) -> Self {
        Self(
            self.0.clone(),
            Default::default(),
            #[cfg(feature = "correctness")]
            _peer,
        )
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn peer_id(&self) -> u64 {
        self.2
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn recording(&self) -> Option<Recording> {
        self.0.borrow().recording.clone()
    }

    #[cfg(feature = "correctness")]
    pub fn record_execution(&self, log: Recording, peers: usize) {
        log.push(Event::World(peers));
        self.0.borrow_mut().recording = Some(log);
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn control(&self, controller: crate::control::Controller) {
        self.0.borrow_mut().controller = Some(controller);
    }

    pub(crate) async fn boundary(&self, point: crate::Fault) -> crate::Result<()> {
        self.1.hit(point, self).await
    }

    pub(crate) fn record<T>(&self, f: impl FnOnce(&mut Trace, f64) -> T) -> Option<T> {
        let mut t = self.0.borrow_mut();
        let now = t.time;
        t.trace.as_mut().map(|trace| f(trace, now))
    }

    pub(crate) fn set_trace(&self, trace: Option<Trace>) -> Option<Trace> {
        std::mem::replace(&mut self.0.borrow_mut().trace, trace)
    }

    pub fn start(&self) {
        let mut timeline = self.0.borrow_mut();
        assert!(timeline.jobs.is_empty());
        assert!(timeline.memory.as_ref().is_none_or(|m| m.idle()));
        timeline.memory = timeline.environment.memory.map(Memory::new).map(Rc::new);
        timeline.api_ms = 0.;
        timeline.bodies = BodyTraffic::default();
        if let Some(server) = &timeline.server {
            server.reset();
        }
        timeline.epoch = timeline.time;
        timeline.jitter = u64::from(timeline.environment.seed);
        if let Some(disk) = &timeline.disk {
            disk.reset();
        }
        drop(timeline);
        self.record(|t, now| t.phase(Phase::Measurement, now));
    }

    pub(crate) fn finish_measurement(&self) {
        let mut t = self.0.borrow_mut();
        assert!(
            t.memory.as_ref().is_none_or(|m| m.idle()),
            "leaked virtual buffer"
        );
        t.memory = None;
    }

    pub fn now(&self) -> f64 {
        self.0.borrow().time
    }

    pub fn elapsed(&self) -> f64 {
        let t = self.0.borrow();
        t.time - t.epoch
    }

    // A cancelled manifest may still hold read leases. Run their releases
    // after dropping the cancelled queue, never re-enter the clock in Drop.
    pub fn defer(&self, task: impl Future<Output = ()> + 'static) {
        self.0.borrow_mut().cleanup.push(Box::pin(task));
    }

    pub fn run<F: Future>(&self, future: F) -> F::Output {
        let result = self.drive(future);
        loop {
            let cleanup = std::mem::take(&mut self.0.borrow_mut().cleanup);
            if cleanup.is_empty() {
                break;
            }
            self.drive(futures_util::future::join_all(cleanup));
        }
        assert!(self.0.borrow().jobs.is_empty(), "leaked pending I/O");
        result
    }

    fn drive<F: Future>(&self, future: F) -> F::Output {
        let ready = Arc::new(Ready(AtomicBool::new(true)));
        let waker = Waker::from(ready.clone());
        let mut task = Box::pin(future);
        #[cfg(feature = "correctness")]
        let controller = self.0.borrow().controller.clone();
        loop {
            #[cfg(feature = "correctness")]
            if let Some(control) = &controller {
                control.poll();
            }
            if ready.0.swap(false, Ordering::Relaxed) {
                let span = self.span(Kind::CpuPoll);
                let result = task.as_mut().poll(&mut Context::from_waker(&waker));
                span.complete(0);
                #[cfg(feature = "correctness")]
                self.event(|_| Event::Polled {
                    ready: result.is_ready(),
                });
                if let Poll::Ready(value) = result {
                    return value;
                }
            } else {
                let wake = self.0.borrow_mut().advance();
                for waiter in wake {
                    waiter.wake();
                }
            }
        }
    }

    #[cfg(feature = "correctness")]
    pub fn advance_to(&self, deadline: f64) {
        let mut timeline = self.0.borrow_mut();
        assert!(timeline.jobs.is_empty());
        timeline.time = timeline.time.max(deadline);
        if let Some(log) = &timeline.recording {
            log.push(Event::Advance(timeline.time));
        }
    }

    pub(crate) async fn wait_until(&self, deadline: f64) {
        let span = self.span(Kind::Timer);
        self.wait_for(Lane::Timer, (deadline - self.now()).max(0.), deadline)
            .await;
        span.complete(0);
    }

    pub async fn wait(&self, lane: Lane, amount: f64) {
        self.wait_for(lane, amount, 0.).await;
    }

    pub fn body_traffic(&self) -> BodyTraffic {
        self.0.borrow().bodies
    }

    pub(crate) async fn upload_body(&self, size: usize) {
        self.request(0, 0).await;
        self.wait_job(Lane::Upload, size as f64, 0., Some(size))
            .await;
    }

    pub(crate) async fn download_body(&self, size: usize) {
        self.wait_job(Lane::Download, size as f64, 0., Some(size))
            .await;
    }

    async fn wait_for(&self, lane: Lane, amount: f64, not_before: f64) {
        self.wait_job(lane, amount, not_before, None).await;
    }

    async fn wait_job(&self, lane: Lane, amount: f64, _not_before: f64, body: Option<usize>) {
        if amount == 0. {
            return;
        }
        assert!(amount.is_finite() && amount > 0.);
        let mut ticket = None;
        poll_fn(|cx| {
            let mut t = self.0.borrow_mut();
            match &mut ticket {
                Some(Ticket {
                    id,
                    #[cfg(feature = "correctness")]
                    delivered,
                    ..
                }) => {
                    let Some(job) = t.jobs.get_mut(id) else {
                        #[cfg(feature = "correctness")]
                        {
                            *delivered = true;
                        }
                        return Poll::Ready(());
                    };
                    job.waiter.clone_from(cx.waker());
                }
                None => {
                    t.next += 1;
                    let id = t.next;
                    t.jobs.insert(
                        id,
                        Job {
                            lane,
                            #[cfg(feature = "correctness")]
                            not_before: _not_before,
                            remaining: amount,
                            waiter: cx.waker().clone(),
                        },
                    );
                    #[cfg(feature = "correctness")]
                    if let Some(log) = &t.recording {
                        log.push(Event::Enqueue {
                            peer: self.peer_id(),
                            ticket: id,
                            lane,
                            not_before: _not_before,
                        });
                    }
                    ticket = Some(Ticket {
                        #[cfg(feature = "correctness")]
                        delivered: false,
                        clock: self.clone(),
                        id,
                        body: body.map(|size| (lane, size)),
                    });
                }
            }
            Poll::Pending
        })
        .await;
    }

    pub async fn request(&self, upload: usize, download: usize) {
        let retry_after = self.1.retry_after();
        if retry_after > self.now() {
            self.wait_for(Lane::Timer, retry_after - self.now(), retry_after)
                .await;
        }
        let reconnect = {
            let t = self.0.borrow();
            let index = t.link_index();
            t.environment.links[index].offline.then(|| {
                let next = t.environment.links[index + 1..]
                    .iter()
                    .find(|link| !link.offline)
                    .unwrap();
                t.epoch + next.after_ms as f64
            })
        };
        if let Some(deadline) = reconnect {
            self.wait_for(Lane::Timer, deadline - self.now(), deadline)
                .await;
        }
        let latency = self.0.borrow_mut().latency();
        self.wait(Lane::Latency, latency).await;
        self.wait(Lane::Upload, upload as f64).await;
        self.wait(Lane::Download, download as f64).await;
    }

    pub async fn stat(&self) {
        self.io(Kind::Stat, 0).await;
    }

    pub async fn disk(&self, bytes: usize, write: bool) {
        self.io(if write { Kind::Write } else { Kind::Read }, bytes)
            .await;
    }

    async fn io(&self, kind: Kind, bytes: usize) {
        let span = self.queue(kind);
        let (disk, delay, work) = {
            let t = self.0.borrow();
            let env = &t.environment;
            let delay = match kind {
                Kind::Write => env.write_ms,
                Kind::Read => env.read_ms,
                _ => env.stat_ms,
            };
            let work = t.disk.as_ref().map_or(bytes as f64, |disk| {
                disk.work(bytes, kind == Kind::Write, env.disk_bytes_per_second)
            });
            (t.disk.clone(), delay, work)
        };
        let _slot = match disk {
            Some(disk) => disk.enter(self).await,
            None => None,
        };
        span.start();
        self.wait(Lane::Timer, delay).await;
        self.wait(Lane::Disk, work).await;
        span.complete(bytes);
    }
}

#[cfg(test)]
mod tests;
