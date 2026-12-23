//! Single-threaded discrete-event clock. Drive ready work to quiescence before
//! advancing all active transfers to the next timer, rate change or completion.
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

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub after_ms: u64,
    pub upload: u64,
    pub download: u64,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Environment {
    pub rtt_ms: f64,
    pub links: Vec<Link>,
    pub stat_ms: f64,
    pub read_ms: f64,
    pub write_ms: f64,
    pub disk_bytes_per_second: u64,
}

#[derive(Clone, Copy)]
pub enum Lane {
    Timer,
    Upload,
    Download,
    Disk,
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
    jobs: BTreeMap<u64, Job>,
    cleanup: Vec<Pin<Box<dyn Future<Output = ()>>>>,
    environment: Environment,
    #[cfg(feature = "correctness")]
    controller: Option<crate::harness::Controller>,
}

impl Timeline {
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
            return vec![self.jobs.remove(&id).unwrap().waiter];
        }
        let index = self
            .environment
            .links
            .partition_point(|step| self.epoch + step.after_ms as f64 <= self.time);
        let link = &self.environment.links[index - 1];
        let mut rates = [
            1.,
            link.upload as f64,
            link.download as f64,
            self.environment.disk_bytes_per_second as f64,
        ];
        let mut counts = [0u32; 4];
        for job in self.jobs.values() {
            counts[job.lane as usize] += 1;
        }
        for i in 1..rates.len() {
            rates[i] /= 1000. * f64::from(counts[i].max(1));
        }
        let next_rate = self
            .environment
            .links
            .get(index)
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
    #[cfg(feature = "correctness")] pub(crate) Rc<crate::harness::Faults>,
);

struct Ready(AtomicBool);
impl Wake for Ready {
    fn wake(self: Arc<Self>) {
        self.0.store(true, Ordering::Relaxed);
    }
}

struct Ticket(Clock, u64);
impl Drop for Ticket {
    fn drop(&mut self) {
        self.0.0.borrow_mut().jobs.remove(&self.1);
    }
}

impl Clock {
    pub fn new(environment: &Environment) -> Self {
        assert!(environment.links.first().is_some_and(|l| l.after_ms == 0));
        assert!(
            environment
                .links
                .windows(2)
                .all(|pair| pair[0].after_ms < pair[1].after_ms)
        );
        assert!(
            environment
                .links
                .iter()
                .all(|l| l.upload > 0 && l.download > 0)
        );
        assert!(environment.disk_bytes_per_second > 0);
        assert!(
            [
                environment.rtt_ms,
                environment.read_ms,
                environment.write_ms,
                environment.stat_ms
            ]
            .into_iter()
            .all(|x| x.is_finite() && x >= 0.)
        );
        Self(
            Rc::new(RefCell::new(Timeline {
                time: 0.,
                epoch: 0.,
                next: 0,
                jobs: BTreeMap::new(),
                cleanup: Vec::new(),
                environment: environment.clone(),
                #[cfg(feature = "correctness")]
                controller: None,
            })),
            #[cfg(feature = "correctness")]
            Default::default(),
        )
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn peer(&self) -> Self {
        Self(self.0.clone(), Default::default())
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn control(&self, controller: crate::harness::Controller) {
        self.0.borrow_mut().controller = Some(controller);
    }

    #[cfg(feature = "correctness")]
    pub(crate) async fn boundary(&self, point: crate::harness::Fault) -> crate::Result<()> {
        self.1.hit(point).await
    }

    pub fn start(&self) {
        let mut timeline = self.0.borrow_mut();
        assert!(timeline.jobs.is_empty());
        timeline.epoch = timeline.time;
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
                if let Poll::Ready(value) = task.as_mut().poll(&mut Context::from_waker(&waker)) {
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
    pub(crate) fn advance_to(&self, deadline: f64) {
        let mut timeline = self.0.borrow_mut();
        assert!(timeline.jobs.is_empty());
        timeline.time = timeline.time.max(deadline);
    }

    pub(crate) async fn wait_until(&self, deadline: f64) {
        self.wait_for(Lane::Timer, (deadline - self.now()).max(0.), deadline)
            .await;
    }

    pub async fn wait(&self, lane: Lane, amount: f64) {
        self.wait_for(lane, amount, 0.).await;
    }

    async fn wait_for(&self, lane: Lane, amount: f64, _not_before: f64) {
        if amount == 0. {
            return;
        }
        assert!(amount.is_finite() && amount > 0.);
        let mut ticket = None;
        poll_fn(|cx| {
            let mut t = self.0.borrow_mut();
            match &ticket {
                Some(Ticket(_, id)) => {
                    let Some(job) = t.jobs.get_mut(id) else {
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
                    ticket = Some(Ticket(self.clone(), id));
                }
            }
            Poll::Pending
        })
        .await;
    }

    pub async fn request(&self, upload: usize, download: usize) {
        let latency = self.0.borrow().environment.rtt_ms;
        self.wait(Lane::Timer, latency).await;
        self.wait(Lane::Upload, upload as f64).await;
        self.wait(Lane::Download, download as f64).await;
    }

    pub async fn stat(&self) {
        let latency = self.0.borrow().environment.stat_ms;
        self.wait(Lane::Timer, latency).await;
    }

    pub async fn disk(&self, bytes: usize, write: bool) {
        let delay = {
            let t = self.0.borrow();
            if write {
                t.environment.write_ms
            } else {
                t.environment.read_ms
            }
        };
        self.wait(Lane::Timer, delay).await;
        self.wait(Lane::Disk, bytes as f64).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clock() -> Clock {
        Clock::new(&Environment {
            rtt_ms: 100.,
            read_ms: 5.,
            write_ms: 10.,
            stat_ms: 0.5,
            disk_bytes_per_second: 1000,
            links: vec![
                Link {
                    after_ms: 0,
                    upload: 1000,
                    download: 1000,
                },
                Link {
                    after_ms: 500,
                    upload: 1000,
                    download: 500,
                },
            ],
        })
    }

    #[test]
    fn timers_overlap_and_competing_transfers_share_only_their_lane() {
        let c = clock();
        c.run(async {
            futures_util::join!(
                async {
                    c.request(0, 100).await;
                    assert_eq!(c.now(), 300.);
                },
                async {
                    c.request(0, 400).await;
                    assert_eq!(c.now(), 700.);
                },
                async {
                    c.request(300, 0).await;
                    assert_eq!(c.now(), 400.);
                },
                async {
                    c.disk(100, false).await;
                    assert_eq!(c.now(), 105.);
                }
            );
        });
        c.start();
        c.run(c.request(0, 250));
        assert_eq!(c.elapsed(), 350.);
    }

    #[test]
    fn deferred_release_runs_after_cancellation_and_can_share_bandwidth() {
        let c = clock();
        c.run(async {
            for _ in 0..2 {
                let inner = c.clone();
                c.defer(async move {
                    inner.request(100, 0).await;
                });
            }
            c.disk(100, true).await;
        });
        assert_eq!(c.now(), 410.);
    }

    #[test]
    fn cancelled_jobs_release_bandwidth_and_idle_time_earns_no_credit() {
        use futures_util::FutureExt;
        let c = clock();
        c.run(async {
            assert!(c.wait(Lane::Disk, 9000.).now_or_never().is_none());
            c.wait(Lane::Timer, 1000.).await;
            c.disk(100, true).await;
        });
        assert_eq!(c.now(), 1110.);
    }
}
