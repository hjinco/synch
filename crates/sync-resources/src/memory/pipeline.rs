//! Bound speculative work before a host reads any bytes. A payload keeps
//! its place across stages, including time spent waiting for an HTTP slot.
use super::{
    ContentReservation, Hold, Kind, Policy, Purpose, SchedulingTargets, Stage, StageQueue, Work,
    schedule::Descriptor,
};
use std::{
    cell::{Cell, RefMut},
    future::poll_fn,
    pin::pin,
    rc::{Rc, Weak},
    task::{Poll, Waker},
};
use sync_platform::Bytes;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct PipelineUsage {
    pub waiting: u64,
    pub bulk: u64,
    pub protected: u64,
}

type Signal = Cell<Option<Waker>>;

#[derive(Default)]
struct Listeners(Vec<Weak<Signal>>);

impl Listeners {
    fn listen(&mut self) -> Rc<Signal> {
        self.0.retain(|weak| weak.strong_count() != 0);
        let signal = Rc::new(Signal::default());
        self.0.push(Rc::downgrade(&signal));
        signal
    }

    fn notify(&mut self, wake: &mut Vec<Waker>) {
        self.0.retain(|weak| {
            let Some(signal) = weak.upgrade() else {
                return false;
            };
            wake.extend(signal.take());
            true
        });
    }
}

#[derive(Default)]
pub(super) struct Flow {
    pub usage: PipelineUsage,
    batched_notes: u64,
    batched_bulk: u64,
    space: Listeners,
    cancellation: Listeners,
}

impl Flow {
    pub fn room(&self, targets: SchedulingTargets) -> bool {
        self.usage.waiting < targets.lookahead
    }

    pub(super) fn window(&self, targets: SchedulingTargets) -> u64 {
        (targets.file_window() + self.batched_notes + self.batched_bulk)
            .min(targets.max_batch_window())
    }

    pub fn remaining(&self, request: &Descriptor, targets: SchedulingTargets) -> u64 {
        if request.policy.bulk() {
            // Only another small attachment may use a parked transfer's place.
            // Large files and manifests still need a full block slot.
            let parked = if request.work.is_some_and(compact_attachment) {
                self.batched_bulk
                    .min(targets.max_batch_window() - targets.file_window())
            } else {
                0
            };
            (targets.blocks + parked).saturating_sub(self.usage.bulk)
        } else {
            // Prepared notes retain their byte grants. As a batch returns,
            // let continuations and foreground edits drain the excess.
            let mut window =
                (targets.file_window() + self.batched_notes).min(targets.max_batch_window());
            if targets.max_batch_window() > targets.file_window()
                && (self.batched_notes != 0 || self.usage.protected > targets.file_window())
                && request
                    .work
                    .is_some_and(|w| w.priority == super::Priority::Interactive)
            {
                window = targets.max_batch_window() + 1;
            }
            window.saturating_sub(self.usage.protected)
        }
    }

    fn batched(&mut self, bulk: bool) -> &mut u64 {
        if bulk {
            &mut self.batched_bulk
        } else {
            &mut self.batched_notes
        }
    }

    fn count(&mut self, policy: Policy) -> &mut u64 {
        if policy.bulk() {
            &mut self.usage.bulk
        } else {
            &mut self.usage.protected
        }
    }

    pub fn acquire(&mut self, policy: Policy) {
        self.usage.waiting -= 1;
        *self.count(policy) += 1;
    }

    pub fn release(&mut self, policy: Policy) {
        *self.count(policy) -= 1;
    }

    pub fn notify_space(&mut self, wake: &mut Vec<Waker>) {
        self.space.notify(wake);
    }

    pub fn notify_all(&mut self, wake: &mut Vec<Waker>) {
        self.notify_space(wake);
        self.cancellation.notify(wake);
    }
}

/// One admitted payload. The operation supplies stage callbacks and owns
/// file identity checks, path locks and all decisions about publication.
pub struct Pipeline<'a, B, E> {
    queue: &'a StageQueue<B, E>,
    generation: u64,
    work: Work,
    first: Cell<Option<Hold>>,
    running: Cell<bool>,
    batched: Cell<bool>,
    http_active: Cell<usize>,
    reservation: ContentReservation<B, E>,
    send: Hold,
}

impl<B: Bytes + Clone + 'static, E: Clone> StageQueue<B, E> {
    pub fn pipeline_usage(&self) -> PipelineUsage {
        self.budget
            .inner
            .borrow()
            .schedule
            .as_ref()
            .unwrap()
            .flow
            .usage
    }

    fn flow(&self) -> RefMut<'_, Flow> {
        RefMut::map(self.budget.inner.borrow_mut(), |ledger| {
            &mut ledger.schedule.as_mut().unwrap().flow
        })
    }

    fn price(&self, mut work: Work, send_bytes: u64) -> Result<Work, E> {
        work.bytes = work
            .bytes
            .checked_add(send_bytes)
            .ok_or_else(|| (self.budget.invalid)("Pipeline byte cost overflow."))?;
        Ok(work)
    }

    /// Pause the source after a declined offer. Recheck this exact work
    /// even if other producers filled the lookahead before the first poll.
    /// No descriptor, buffer or stage permit is queued by this wait.
    pub async fn wait_for_space(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
    ) -> Result<(), E> {
        self.check(generation)?;
        let work = self.price(work, send_bytes)?;
        self.wait_for_payload(generation, work, self.policy(work))
            .await
    }

    async fn wait_for_payload(&self, generation: u64, work: Work, policy: Policy) -> Result<(), E> {
        let bytes = self
            .budget
            .inner
            .borrow()
            .validate_request(work.bytes as f64, policy)
            .map_err(self.budget.invalid)?;
        let mut candidate = Descriptor {
            bytes,
            policy,
            work: Some(work),
            kind: Kind::Payload,
            arrival: 0,
        };
        let signal = self.flow().space.listen();
        poll_fn(|cx| {
            self.check(generation)?;
            let ledger = self.budget.inner.borrow();
            candidate.arrival = ledger.schedule.as_ref().unwrap().grants;
            if ledger.can_enqueue(&candidate) {
                Poll::Ready(Ok(()))
            } else {
                signal.set(Some(cx.waker().clone()));
                Poll::Pending
            }
        })
        .await
    }

    /// Guard a whole drain, including time spent outside stage callbacks
    /// (for example, waiting on path ownership or a store transaction).
    pub async fn guard<T>(
        &self,
        generation: u64,
        work: impl Future<Output = Result<T, E>>,
    ) -> Result<T, E> {
        self.check(generation)?;
        let signal = self.flow().cancellation.listen();
        let result = {
            let mut run = pin!(work);
            poll_fn(|cx| {
                self.check(generation)?;
                signal.set(Some(cx.waker().clone()));
                let result = run.as_mut().poll(cx);
                self.check(generation)?;
                result
            })
            .await
        };
        self.check(generation)?;
        result
    }

    async fn admitted(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
        start: super::stages::Pending<B, E>,
    ) -> Result<Pipeline<'_, B, E>, E> {
        let reservation = start.ready().await?;
        self.check(generation)?;
        let send = reservation.hold(send_bytes)?;
        Ok(Pipeline {
            queue: self,
            generation,
            work,
            first: Cell::new(Some(reservation.stage_permit(send.clone())?)),
            running: Cell::new(false),
            batched: Cell::new(false),
            http_active: Cell::new(0),
            reservation,
            send,
        })
    }

    /// For a multi-step operation already inside `guard`. Keep one
    /// descriptor at the producer until it fits the shared lookahead.
    pub async fn start(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
    ) -> Result<Pipeline<'_, B, E>, E> {
        let priced = self.price(work, send_bytes)?;
        self.start_priced(generation, priced, send_bytes, self.policy(priced))
            .await
    }

    /// Like start, but for one required whole file with no streaming path.
    /// Price the send copy before deciding whether ordinary admission fits.
    pub async fn start_whole_file(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
    ) -> Result<Pipeline<'_, B, E>, E> {
        let priced = self.price(work, send_bytes)?;
        let policy = self.budget.whole_file_policy(priced.bytes, priced.purpose);
        self.start_priced(generation, priced, send_bytes, policy)
            .await
    }

    async fn start_priced(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
        policy: Policy,
    ) -> Result<Pipeline<'_, B, E>, E> {
        loop {
            if let Some(start) = self.submit(generation, work, policy, Kind::Payload)? {
                return self.admitted(generation, work, send_bytes, start).await;
            }
            self.wait_for_payload(generation, work, policy).await?;
        }
    }

    /// Submit the first stage with a payload-free callback. The work price
    /// excludes the additional host send copy. None means backpressure:
    /// keep the source cursor in place and retry after capacity returns.
    pub fn try_start<T>(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
        process: impl AsyncFnOnce(&mut Pipeline<'_, B, E>) -> Result<T, E>,
    ) -> Result<Option<impl Future<Output = Result<T, E>>>, E> {
        let work = self.price(work, send_bytes)?;
        let Some(start) = self.submit(generation, work, self.policy(work), Kind::Payload)? else {
            return Ok(None);
        };
        Ok(Some(async move {
            let mut pipeline = self.admitted(generation, work, send_bytes, start).await?;
            let result = self.guard(generation, process(&mut pipeline)).await;
            drop(pipeline);
            self.check(generation)?;
            result
        }))
    }
}

struct Running<'a>(&'a Cell<bool>);
impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.0.set(false);
    }
}

struct Batched<'a, B: Bytes + Clone + 'static, E: Clone> {
    queue: &'a StageQueue<B, E>,
    active: &'a Cell<bool>,
    bulk: bool,
}

impl<B: Bytes + Clone + 'static, E: Clone> Drop for Batched<'_, B, E> {
    fn drop(&mut self) {
        self.active.set(false);
        *self.queue.flow().batched(self.bulk) -= 1;
    }
}

fn compact_attachment(work: Work) -> bool {
    work.priority == super::Priority::Attachment
        && matches!(work.purpose, Purpose::Other)
        && work.bytes < (1 << 20)
}

struct HttpActive<'a>(&'a Cell<usize>);
impl Drop for HttpActive<'_> {
    fn drop(&mut self) {
        self.0.set(self.0.get() - 1);
    }
}
impl<B: Bytes + Clone + 'static, E: Clone> Pipeline<'_, B, E> {
    /// A protected note priced for a small transfer and its metadata.
    pub fn compact_note(&self) -> bool {
        !self.bulk()
            && self.priority() == super::Priority::Note
            && matches!(self.work.purpose, Purpose::Note)
            && self.work.bytes <= (1 << 20)
    }

    /// Temporarily let a producer prepare another file while this small
    /// note shares a request. Keep its payload, bytes and stage limits.
    pub fn batch_slot(&self) -> Option<impl Drop + '_> {
        self.park(self.compact_note())
    }

    /// A direct block joining a negotiated transfer can share a request
    /// while retaining its own byte charge and original HTTP priority.
    pub fn transfer_slot(&self) -> Option<impl Drop + '_> {
        self.park(self.compact_note() || compact_attachment(self.work))
    }

    fn park(&self, eligible: bool) -> Option<impl Drop + '_> {
        if !eligible
            || self.running.get()
            || self.http_active.get() != 0
            || self.batched.replace(true)
        {
            return None;
        }
        let guard = Batched {
            queue: self.queue,
            active: &self.batched,
            bulk: self.bulk(),
        };
        *self.queue.flow().batched(guard.bulk) += 1;
        let wake = self.queue.budget.inner.borrow_mut().drain();
        for waker in wake {
            waker.wake();
        }
        Some(guard)
    }

    pub fn priority(&self) -> super::Priority {
        self.work.priority
    }

    pub fn bulk(&self) -> bool {
        self.reservation.lease.policy.bulk()
    }

    pub fn reservation(&self) -> &ContentReservation<B, E> {
        &self.reservation
    }

    /// Maximum concurrent bulk HTTP requests this pipeline may issue based on
    /// current scheduling targets, always leaving at least 1 HTTP slot for
    /// protected control and note traffic. Keeps mobile sequential to stay
    /// within tighter mobile memory ceilings.
    pub fn http_window(&self) -> usize {
        if self.queue.budget.resource_profile() == Some(super::ResourceProfile::ObsidianMobile) {
            return 1;
        }
        self.queue.budget.scheduling_targets().map_or(1, |targets| {
            targets
                .http_requests
                .saturating_sub(1)
                .max(1)
                .min(targets.blocks) as usize
        })
    }

    async fn continuation(&self, work: Work) -> Result<Hold, E> {
        self.queue
            .continuation(self.generation, work, self.send.clone())
            .await
    }

    /// Control work needed to finish this payload, such as lease renewal.
    /// It can borrow the protected HTTP permit while content work drains.
    pub async fn control(&self, stage: Stage) -> Result<Hold, E> {
        self.continuation(Work {
            stage,
            bytes: 0,
            priority: super::Priority::Note,
            purpose: Purpose::Control,
        })
        .await
    }

    /// Run a bounded concurrent `Stage::Http` continuation without triggering
    /// the single-stage `running` guard. Up to `max_concurrent` HTTP requests
    /// may execute concurrently on this pipeline, each holding its own
    /// `Stage::Http` permit from the shared `StageQueue`.
    pub async fn http_stage<T>(
        &self,
        max_concurrent: usize,
        run: impl AsyncFnOnce(&ContentReservation<B, E>, Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        self.queue.check(self.generation)?;
        let active = self.http_active.get();
        if max_concurrent == 0 || active >= max_concurrent {
            return Err((self.queue.budget.invalid)(
                "Concurrent HTTP stage limit exceeded.",
            ));
        }
        self.http_active.set(active + 1);
        let _active = HttpActive(&self.http_active);
        let purpose = if self.reservation.lease.policy.bulk() {
            Purpose::Other
        } else {
            self.work.purpose
        };
        let permit = self
            .continuation(Work {
                stage: Stage::Http,
                bytes: 0,
                purpose,
                ..self.work
            })
            .await?;
        let result = permit.scope(run(&self.reservation, permit.clone())).await;
        drop(permit);
        self.queue.check(self.generation)?;
        result
    }

    /// Run one stage at a time. A detached host must keep the supplied
    /// hold until completion. The next stage never waits for more bytes.
    pub async fn stage<T>(
        &self,
        stage: Stage,
        run: impl AsyncFnOnce(&ContentReservation<B, E>, Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        self.queue.check(self.generation)?;
        if self.running.replace(true) {
            return Err((self.queue.budget.invalid)("Overlapping pipeline stages."));
        }
        let _running = Running(&self.running);
        let permit = if let Some(permit) = self.first.take() {
            if stage != self.work.stage {
                return Err((self.queue.budget.invalid)(
                    "Unexpected initial pipeline stage.",
                ));
            }
            permit
        } else {
            // A bulk-priced note cannot acquire the protected HTTP slot
            // just because its bytes were charged at the previous stage.
            let purpose = if self.reservation.lease.policy.bulk() {
                Purpose::Other
            } else {
                self.work.purpose
            };
            self.continuation(Work {
                stage,
                bytes: 0,
                purpose,
                ..self.work
            })
            .await?
        };
        let result = permit.scope(run(&self.reservation, permit.clone())).await;
        drop(permit);
        self.queue.check(self.generation)?;
        result
    }
}
