//! Bound speculative work before a host reads any bytes. A payload keeps
//! its place across stages, including time spent waiting for an HTTP slot.
use super::schedule::Turn;
use super::{
    Budget, ContentReservation, Hold, Kind, Policy, Purpose, ResourceUsage, SchedulingTargets,
    Stage, StageQueue, Work,
    schedule::Descriptor,
    transport::{BatchMember, Ticket, Transport},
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
struct Listeners<T>(Vec<(Weak<Signal>, T)>);

impl<T> Listeners<T> {
    fn listen(&mut self, interest: T) -> Rc<Signal> {
        self.0.retain(|(weak, _)| weak.strong_count() != 0);
        let signal = Rc::new(Signal::default());
        self.0.push((Rc::downgrade(&signal), interest));
        signal
    }

    fn notify(&mut self, wake: &mut Vec<Waker>, ready: impl Fn(&T) -> bool) {
        self.0.retain(|(weak, interest)| {
            if !ready(interest) {
                return weak.strong_count() != 0;
            }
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
    pub transport: Transport,
    batched_notes: u64,
    batched_bulk: u64,
    space: Listeners<ResourceUsage>,
    cancellation: Listeners<()>,
}

impl Flow {
    pub(super) fn window(&self, targets: SchedulingTargets) -> u64 {
        (targets.file_window() + self.batched_notes + self.batched_bulk)
            .min(targets.max_batch_window())
    }

    #[inline]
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
        *self.count(policy) += 1;
    }

    pub fn release(&mut self, policy: Policy) {
        *self.count(policy) -= 1;
    }

    pub fn notify_space(&mut self, wake: &mut Vec<Waker>, permits: Option<ResourceUsage>) {
        self.space
            .notify(wake, |cost| permits.is_none_or(|free| cost.fits(free)));
    }

    pub fn notify_all(&mut self, wake: &mut Vec<Waker>) {
        self.notify_space(wake, None);
        self.cancellation.notify(wake, |_| true);
    }
}

/// Drop before awaiting a grant. Cancellation of a parked producer
/// must wake its successor even when no other capacity changes.
struct Parked<'a, B, E> {
    queue: &'a StageQueue<B, E>,
    turn: Turn,
}

impl<B, E> Drop for Parked<'_, B, E> {
    fn drop(&mut self) {
        let wake = {
            let mut budget = self.queue.budget.inner.borrow_mut();
            let schedule = budget.schedule.as_mut().unwrap();
            if !schedule.producers.depart(&self.turn) {
                return;
            }
            // This turn may have deferred a standalone or a continuation.
            budget.drain()
        };
        for waker in wake {
            waker.wake();
        }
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
    reservation: ContentReservation<B, E>,
    send: Hold,
    ticket: Ticket,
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
    /// The descriptor stays here. This wait holds no buffer or permit.
    pub async fn wait_for_space(
        &self,
        generation: u64,
        work: Work,
        send_bytes: u64,
    ) -> Result<(), E> {
        self.check(generation)?;
        let work = self.price(work, send_bytes)?;
        let parked = self.park(work, self.policy(work))?;
        self.wait_for_turn(generation, &parked.turn).await
    }

    fn park(&self, work: Work, policy: Policy) -> Result<Parked<'_, B, E>, E> {
        let mut budget = self.budget.inner.borrow_mut();
        let bytes = budget
            .validate_request(work.bytes as f64, policy)
            .map_err(self.budget.invalid)?;
        let schedule = budget.schedule.as_mut().unwrap();
        let turn = schedule.producers.park(Descriptor {
            session: self.session,
            bytes,
            policy,
            work: Some(work),
            kind: Kind::Payload,
            arrival: schedule.selector.clock(),
        });
        Ok(Parked { queue: self, turn })
    }

    async fn wait_for_turn(&self, generation: u64, turn: &Turn) -> Result<(), E> {
        let signal = self.flow().space.listen(turn.cost());
        poll_fn(|cx| {
            self.check(generation)?;
            let ledger = self.budget.inner.borrow();
            if ledger.can_enqueue(turn, Some(turn)) {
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
        let signal = self.flow().cancellation.listen(());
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
        Pipeline::new(self, generation, work, reservation, send_bytes, true)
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
        let start = match self.submit(generation, work, policy, Kind::Payload, None)? {
            Some(start) => start,
            None => {
                let parked = self.park(work, policy)?;
                loop {
                    self.wait_for_turn(generation, &parked.turn).await?;
                    if let Some(start) =
                        self.submit(generation, work, policy, Kind::Payload, Some(&parked.turn))?
                    {
                        break start;
                    }
                }
            }
        };
        self.admitted(generation, work, send_bytes, start).await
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
        let Some(start) = self.submit(generation, work, self.policy(work), Kind::Payload, None)?
        else {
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

impl<'a, B: Bytes + Clone + 'static, E: Clone> Pipeline<'a, B, E> {
    fn new(
        queue: &'a StageQueue<B, E>,
        generation: u64,
        work: Work,
        reservation: ContentReservation<B, E>,
        send_bytes: u64,
        initial_stage: bool,
    ) -> Result<Self, E> {
        let send = reservation.hold(send_bytes)?;
        let first = initial_stage
            .then(|| reservation.stage_permit(send.clone()))
            .transpose()?;
        Ok(Self {
            queue,
            generation,
            work,
            first: Cell::new(first),
            running: Cell::new(false),
            batched: Cell::new(false),
            reservation,
            send,
            ticket: Ticket::default(),
        })
    }

    fn active_bytes(&self) -> Result<u64, E> {
        self.queue.check(self.generation)?;
        self.reservation
            .lease
            .active_bytes()
            .map_err(self.queue.budget.invalid)
    }

    /// Reserve another independent block on this session. The parent
    /// keeps enough memory to finish. A declined request owns no resources
    /// and must fall back to the parent's serial path without waiting.
    /// `buffers` excludes the separately pinned host transport copy.
    pub fn try_block(&self, buffers: u64, send_bytes: u64) -> Result<Option<Self>, E> {
        self.reserve_block(buffers, send_bytes, None)
    }

    /// Only a speculative GET may use a fresh download estimate.
    pub fn try_download(&self, buffers: u64, now: f64) -> Result<Option<Self>, E> {
        self.reserve_block(buffers, 0, Some(now))
    }

    fn reserve_block(
        &self,
        buffers: u64,
        send_bytes: u64,
        download_at: Option<f64>,
    ) -> Result<Option<Self>, E> {
        self.active_bytes()?;
        if self.reservation.lease.policy != Policy::Bulk {
            return Ok(None);
        }
        let work = self.queue.price(
            Work {
                bytes: buffers,
                priority: super::Priority::Bulk,
                purpose: Purpose::Other,
                ..self.work
            },
            send_bytes,
        )?;
        let budget = &self.queue.budget;
        let Some(lease) = Budget::try_block(&budget.inner, work.bytes, download_at) else {
            return Ok(None);
        };
        let reservation = ContentReservation {
            lease,
            budget: budget.clone(),
        };
        Self::new(
            self.queue,
            self.generation,
            work,
            reservation,
            send_bytes,
            false,
        )
        .map(Some)
    }

    /// Track one payload from preparation through HTTP completion. The
    /// returned hold owns the demand across retries. Drop it before issuing
    /// an unrelated request. This never authorizes additional allocations.
    pub fn queue_transfer(&self, bytes: u64) -> Result<Hold, E> {
        if bytes > self.active_bytes()? || bytes == 0 {
            return Err((self.queue.budget.invalid)(
                "Transfer exceeds the pipeline reservation.",
            ));
        }
        let transport = self.queue.flow().transport.clone();
        self.ticket
            .queue(transport, bytes, self.send.clone())
            .map_err(self.queue.budget.invalid)
    }

    /// Charge a share of the assembled frame and its host copy. A
    /// cancelled offer releases its queued bytes and transfer guard.
    pub fn batch_member(&self, cost: u64, header: u64, guard: Hold) -> Result<BatchMember, E> {
        self.active_bytes()?;
        let copies = cost
            .checked_add(header)
            .and_then(|n| n.checked_mul(2))
            .filter(|_| cost != 0)
            .ok_or_else(|| (self.queue.budget.invalid)("Invalid batch member size."))?;
        let buffers = self.reservation.hold(copies)?;
        Ok(BatchMember::new(
            self.queue.flow().transport.clone(),
            (self.queue.session, self.generation),
            cost,
            header,
            Hold::retain((buffers, guard)),
        ))
    }

    /// Register a complete frame for the leader's next HTTP stage.
    pub fn queue_batch<'m>(
        &self,
        bytes: u64,
        members: impl IntoIterator<Item = &'m mut BatchMember>,
    ) -> Result<Hold, E> {
        self.active_bytes()?;
        let transport = self.queue.flow().transport.clone();
        self.ticket
            .batch(
                transport,
                (self.queue.session, self.generation),
                bytes,
                members,
            )
            .map_err(self.queue.budget.invalid)
    }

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
        if !eligible || self.running.get() || self.batched.replace(true) {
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

    async fn continuation(&self, work: Work) -> Result<Hold, E> {
        self.active_bytes()?;
        let permit = self
            .queue
            .continuation(self.generation, work, self.send.clone())
            .await?;
        self.active_bytes()?;
        Ok(permit)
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

    /// Run one stage at a time. A detached host must keep the supplied
    /// hold until completion. The next stage never waits for more bytes.
    pub async fn stage<T>(
        &self,
        stage: Stage,
        run: impl AsyncFnOnce(&ContentReservation<B, E>, Hold) -> Result<T, E>,
    ) -> Result<T, E> {
        self.active_bytes()?;
        if self.running.replace(true) {
            return Err((self.queue.budget.invalid)("Overlapping pipeline stages."));
        }
        let _running = Running(&self.running);
        if stage == Stage::Http
            && let Some(returned) = self.ticket.prior()
        {
            self.queue
                .guard(self.generation, async {
                    returned.wait().await;
                    Ok(())
                })
                .await?;
            self.active_bytes()?;
        }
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
        let permit = if stage == Stage::Http {
            self.ticket
                .dispatch(permit)
                .map_err(self.queue.budget.invalid)?
        } else {
            permit
        };
        let result = permit.scope(run(&self.reservation, permit.clone())).await;
        drop(permit);
        self.queue.check(self.generation)?;
        result
    }
}
