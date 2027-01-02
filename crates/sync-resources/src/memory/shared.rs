//! Budget clones share reservations, eviction order and cancellation.
//! A caller chooses each buffer cache's capacity and lifetime.
use super::{
    AdmissionMetrics, Budget, CacheId, Kind, Lease, MemoryUsage, Policy, Purpose, Reservation,
    ResourceLimits, ResourceProfile, SharedBudget,
};
use std::{
    cell::{OnceCell, RefCell},
    rc::Rc,
};
use sync_platform::Bytes;

pub(super) type Scope = (String, String);

#[derive(Clone)]
pub struct ByteBudget<B, E> {
    pub(super) inner: SharedBudget<Scope, B>,
    closed: Rc<OnceCell<E>>,
    pub(super) invalid: fn(&str) -> E,
}

impl<B: Bytes + Clone, E> ByteBudget<B, E> {
    pub fn resource_profile(&self) -> Option<ResourceProfile> {
        self.inner.borrow().schedule.as_ref().map(|s| s.profile)
    }

    /// A snapshot of the immutable limits shared by all consumers.
    pub fn resource_limits(&self) -> Option<ResourceLimits> {
        self.inner.borrow().schedule.as_ref().map(|s| s.limits)
    }

    /// Whether a bounded reservation can ever fit, even with v2 admission.
    pub fn fits(&self, bytes: u64) -> bool {
        self.inner
            .borrow()
            .validate_request(bytes as f64, Policy::Bounded)
            .is_ok()
    }

    /// Ordinary work must leave the protected allowance available.
    pub fn bulk_capacity(&self) -> u64 {
        self.inner.borrow().bulk_limit() as u64
    }

    pub fn fits_bulk(&self, bytes: u64) -> bool {
        self.fits_for(bytes, Purpose::Other)
    }

    pub(super) fn policy(&self, bytes: u64, purpose: Purpose) -> Policy {
        self.resource_limits().map_or(Policy::Bulk, |limits| {
            Policy::for_purpose(purpose, bytes, limits)
        })
    }

    pub(super) fn whole_file_policy(&self, bytes: u64, purpose: Purpose) -> Policy {
        let ordinary = self.policy(bytes, purpose);
        let ledger = self.inner.borrow();
        let eligible = ledger.default_policy == Policy::LegacyV2
            || ledger
                .schedule
                .as_ref()
                .is_some_and(|s| s.profile != ResourceProfile::Cli);
        if eligible
            && !matches!(purpose, Purpose::Control)
            && ordinary == Policy::Bulk
            && bytes as f64 > ledger.bulk_limit()
        {
            Policy::Exclusive
        } else {
            ordinary
        }
    }

    /// Check eligibility without enqueueing or mistaking contention for
    /// an impossible request on a strict budget.
    pub fn fits_whole_file(&self, bytes: u64, purpose: Purpose) -> bool {
        let policy = self.whole_file_policy(bytes, purpose);
        self.inner
            .borrow()
            .validate_request(bytes as f64, policy)
            .is_ok()
    }

    /// Preflight with the same protected allowance as a scheduled stage.
    pub fn fits_for(&self, bytes: u64, purpose: Purpose) -> bool {
        let policy = self.policy(bytes, purpose);
        self.inner
            .borrow()
            .validate_request(bytes as f64, policy)
            .is_ok()
    }

    pub fn pending(&self) -> usize {
        self.inner.borrow().pending()
    }

    /// No live buffers, payloads, queued admissions or stage permits.
    /// Includes standalone control work that can hold a zero-byte grant.
    pub fn is_idle(&self) -> bool {
        let budget = self.inner.borrow();
        budget.active == 0
            && budget.reserved == 0.
            && budget.retained == 0.
            && budget.cached_bytes() == 0.
            && budget.pending() == 0
            && budget
                .schedule
                .as_ref()
                .is_none_or(|s| s.used == Default::default() && s.flow.usage == Default::default())
    }

    pub fn usage(&self) -> MemoryUsage {
        let budget = self.inner.borrow();
        MemoryUsage {
            reserved: budget.reserved,
            retained: budget.retained,
            cached: budget.cached_bytes(),
            pending: budget.pending(),
        }
    }

    /// Start once for all handles. Include current usage in the peaks and
    /// count only events from this point forward. Repeated calls do not reset.
    pub fn enable_metrics(&self) {
        let mut budget = self.inner.borrow_mut();
        if budget.metrics.is_none() {
            budget.metrics = Some(Box::new(AdmissionMetrics {
                peak_retained: budget.retained,
                peak_pending: budget.pending(),
                ..Default::default()
            }));
            if let Some(schedule) = &mut budget.schedule
                && schedule.profile == ResourceProfile::Cli
            {
                schedule.planning = Some(Default::default());
            }
            budget.record_charge();
            budget.record_schedule();
        }
    }

    /// Include completed attempts, including errors. Ignore clock reversals.
    pub fn record_stage(&self, stage: super::Stage, wait_ms: f64, service_ms: f64) {
        use super::Stage;
        let mut budget = self.inner.borrow_mut();
        let Some(metrics) = budget.metrics.as_mut() else {
            return;
        };
        let times = metrics.stage_timings.get_or_insert_default();
        let sample = match stage {
            Stage::Cpu => &mut times.cpu,
            Stage::Disk => &mut times.disk,
            Stage::ReadAndHash => &mut times.read_and_hash,
            Stage::Http => &mut times.http,
        };
        sample.calls += 1;
        sample.wait_ms += wait_ms.max(0.);
        sample.service_ms += service_ms.max(0.);
    }

    /// Measurements remain readable after cancellation.
    pub fn metrics(&self) -> Option<AdmissionMetrics> {
        let ledger = self.inner.borrow();
        let mut metrics = *ledger.metrics.as_deref()?;
        if let Some(stats) = ledger.schedule.as_ref().and_then(|s| s.planning.as_ref()) {
            let snapshot = *stats.lock().unwrap_or_else(|e| e.into_inner());
            if snapshot.calls != 0 {
                metrics.planning = Some(snapshot);
            }
        }
        Some(metrics)
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    /// Compatibility budget. Only v2 may grow after allocation.
    pub fn new(limit: Option<f64>, invalid: fn(&str) -> E) -> Result<Self, E> {
        let limit = limit.unwrap_or_else(|| super::budget(None, false));
        Self::with_policy(limit, invalid, Policy::LegacyV2)
    }

    pub(super) fn scheduled(
        profile: ResourceProfile,
        limits: ResourceLimits,
        invalid: fn(&str) -> E,
    ) -> Result<Self, E> {
        // Unclassified v2 work cannot draw from the protected share.
        let budget = Self::with_policy(limits.bytes as f64, invalid, Policy::Bulk)?;
        budget.inner.borrow_mut().schedule = Some(Box::new(super::Schedule::new(profile, limits)));
        Ok(budget)
    }

    /// All readers sharing this budget must acquire capacity before allocating.
    /// An impossible request fails immediately, even when the queue is empty.
    pub fn bounded(limit: u64, invalid: fn(&str) -> E) -> Result<Self, E> {
        Self::with_policy(limit as f64, invalid, Policy::Bounded)
    }

    fn with_policy(limit: f64, invalid: fn(&str) -> E, policy: Policy) -> Result<Self, E> {
        Ok(Self {
            inner: Rc::new(RefCell::new(Budget::new(limit, policy).map_err(invalid)?)),
            closed: Rc::default(),
            invalid,
        })
    }

    pub fn reason(&self) -> Option<&E> {
        self.closed.get()
    }

    pub fn check(&self) -> Result<(), E> {
        self.reason().cloned().map_or(Ok(()), Err)
    }

    pub fn cancel(&self, reason: E) {
        // Publish the first reason before waking waiters. Active work retains
        // its reservation until it finishes or releases it explicitly.
        if self.closed.set(reason).is_ok() {
            Budget::cancel_pending(&self.inner);
        }
    }

    /// Bounded work eligible for the full ceiling, even on a v2 budget.
    pub fn request_bounded(
        &self,
        bytes: u64,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        self.request_with(bytes as f64, Policy::Bounded)
    }

    /// Standalone readers have no session generation. They share the shared
    /// disk and CPU limits and keep the bounded reader's full byte ceiling.
    pub async fn request_hash(&self, bytes: u64) -> Result<ContentReservation<B, E>, E> {
        use super::{Priority, Stage, Work};
        if self.resource_limits().is_none() {
            return self.request_bounded(bytes).await;
        }
        self.check()?;
        let work = Work {
            stage: Stage::ReadAndHash,
            priority: Priority::Background,
            purpose: Purpose::Other,
            bytes,
        };
        let lease = Budget::enqueue(
            &self.inner,
            bytes as f64,
            Policy::Bounded,
            Some(work),
            Kind::Standalone,
            Default::default(),
            None,
        )
        .map_err(self.invalid)?
        .expect("standalone hash");
        let ready = lease.ready().await;
        self.check()?;
        debug_assert!(ready);
        Ok(ContentReservation {
            lease,
            budget: self.clone(),
        })
    }

    /// Bounded work that cannot consume bytes protected for notes and metadata.
    pub fn request_bulk(
        &self,
        bytes: u64,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        self.request_for(bytes, Purpose::Other)
    }

    /// Byte-only admission for an operation that does not acquire stage permits.
    pub fn request_for(
        &self,
        bytes: u64,
        purpose: Purpose,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        self.request_with(bytes as f64, self.policy(bytes, purpose))
    }

    /// For a required, known-size Obsidian operation without a streaming
    /// path. Supply the complete peak, including copies. Recheck the input
    /// before I/O and release before repricing. Never use for speculation.
    pub fn request_whole_file(
        &self,
        bytes: u64,
        purpose: Purpose,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        self.request_with(bytes as f64, self.whole_file_policy(bytes, purpose))
    }

    /// V2 admission. Scheduled budgets apply the bulk limit until a job
    /// explicitly qualifies for the protected share.
    pub fn request(
        &self,
        bytes: f64,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        let policy = self.inner.borrow().default_policy;
        self.request_with(bytes, policy)
    }

    fn request_with(
        &self,
        bytes: f64,
        policy: Policy,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        let invalid = self.invalid;
        let request = self
            .check()
            .and_then(|()| Budget::request(&self.inner, bytes, policy).map_err(invalid));
        let budget = self.clone();
        async move {
            let lease = request?.await.ok_or_else(|| {
                budget
                    .reason()
                    .expect("only cancellation rejects pending requests")
                    .clone()
            })?;
            Ok(ContentReservation { lease, budget })
        }
    }

    /// Legacy journal records carry no trustworthy sizes before loading.
    /// A scheduled profile may use its bulk window, never an unpriced overage.
    pub async fn request_replay(&self) -> Result<ContentReservation<B, E>, E> {
        if self.inner.borrow().default_policy == Policy::LegacyV2 {
            self.exclusive().await
        } else {
            self.request_bulk(self.bulk_capacity()).await
        }
    }

    /// Legacy oversized admission. Bounded budgets reject this request.
    pub fn exclusive(
        &self,
    ) -> impl Future<Output = Result<ContentReservation<B, E>, E>> + use<B, E> {
        let bytes = self.inner.borrow().exclusive_size();
        self.request(bytes)
    }

    /// A cache cannot exceed its own byte limit or the shared budget.
    /// Active work may reclaim cached buffers before waiting for memory.
    pub fn create_cache(&self, limit: u64) -> Result<BufferCache<B, E>, E> {
        self.check()?;
        let id = self.inner.borrow_mut().open_cache(limit);
        Ok(BufferCache {
            budget: self.clone(),
            id,
        })
    }
}

#[derive(Clone)]
pub struct ContentReservation<B, E> {
    pub(super) lease: Rc<Lease<Scope, B>>,
    pub(super) budget: ByteBudget<B, E>,
}

impl<B: Bytes + Clone, E: Clone> ContentReservation<B, E> {
    /// Try to reserve a total capacity before growing a bounded buffer.
    /// On contention, leave both the grant and the cache unchanged.
    pub fn try_grow_to(&self, total: u64) -> Result<bool, E> {
        self.budget.check()?;
        self.lease.try_grow_to(total).map_err(self.budget.invalid)
    }

    /// Pass in all buffers covered by this grant. If the new capacity cannot
    /// be acquired immediately, drop them and return the old grant before
    /// joining the FIFO. A missing buffer means the reader must start over.
    pub fn grow_or_restart<T>(
        self,
        total: u64,
        buffers: T,
    ) -> impl Future<Output = Result<ReadWindow<T, Self>, E>> {
        ReadWindow {
            buffers: Some(buffers),
            reservation: self,
        }
        .grow(total)
    }
}

/// Keep the window intact while reading. Fields drop in declaration order:
/// even an unpolled or cancelled read frees buffers before waking waiters.
pub struct ReadWindow<T, R> {
    pub buffers: Option<T>,
    pub reservation: R,
}

impl<T, B: Bytes + Clone, E: Clone> ReadWindow<T, ContentReservation<B, E>> {
    async fn grow(mut self, total: u64) -> Result<Self, E> {
        if self.reservation.try_grow_to(total)? {
            return Ok(self);
        }
        self.buffers = None;
        let previous = &self.reservation;
        if previous.lease.payload {
            return Err((previous.budget.invalid)(
                "Restart through pipeline admission.",
            ));
        }
        if Rc::strong_count(&previous.lease) != 1 {
            return Err((previous.budget.invalid)(
                "Cannot restart a shared reservation.",
            ));
        }
        previous.lease.release();
        self.reservation = previous
            .budget
            .request_with(total as f64, previous.lease.policy)
            .await?;
        Ok(self)
    }
}

impl<B: 'static, E> Reservation for ContentReservation<B, E> {
    type Error = E;
    fn retain(&self, bytes: f64) -> Result<(), E> {
        self.lease.retain(bytes).map_err(self.budget.invalid)
    }
    fn remaining(&self) -> Option<u64> {
        self.lease.remaining()
    }
    fn pin(&self) -> Result<super::Hold, E> {
        self.hold(0)
    }
    fn release(&self) {
        self.lease.release();
    }
}

pub struct BufferCache<B, E> {
    budget: ByteBudget<B, E>,
    id: CacheId,
}

impl<B, E> Drop for BufferCache<B, E> {
    fn drop(&mut self) {
        self.budget.inner.borrow_mut().close_cache(self.id);
    }
}

impl<B: Bytes + Clone, E> BufferCache<B, E> {
    pub fn budget(&self) -> &ByteBudget<B, E> {
        &self.budget
    }
    pub fn get(&self, vault: &str, id: &str, metadata: &str) -> Option<B> {
        self.budget
            .inner
            .borrow()
            .cached(self.id, id, &(vault.into(), metadata.into()))
            .cloned()
    }
    pub fn put(&self, vault: &str, id: &str, metadata: &str, bytes: &B) {
        let size = bytes.capacity_bytes();
        self.budget.inner.borrow_mut().cache(
            self.id,
            id.into(),
            (vault.into(), metadata.into()),
            bytes,
            size,
        );
    }
    /// Transfer the allocation to an already admitted retry. No copy is
    /// made and a mismatched scope cannot consume another vault's entry.
    pub fn take(&self, vault: &str, id: &str, metadata: &str) -> Option<B> {
        self.budget
            .inner
            .borrow_mut()
            .take(self.id, id, &(vault.into(), metadata.into()))
    }

    pub fn put_owned(&self, vault: &str, id: &str, metadata: &str, bytes: B) {
        let size = bytes.capacity_bytes();
        self.budget.inner.borrow_mut().cache_with(
            self.id,
            id.into(),
            (vault.into(), metadata.into()),
            || bytes,
            size,
        );
    }

    pub fn forget(&self, id: &str) {
        self.budget.inner.borrow_mut().forget(self.id, id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    fn budget() -> ByteBudget<Vec<u8>, String> {
        ByteBudget::new(Some(8.), str::to_owned).unwrap()
    }

    #[test]
    fn replay_must_fit_the_window_and_releases_it_for_restart() {
        let owner = ByteBudget::<Vec<u8>, String>::bounded(8, str::to_owned).unwrap();
        let grant = owner.request_replay().now_or_never().unwrap().unwrap();
        assert!(grant.retain(9.).is_err());
        assert!(owner.request_bulk(1).now_or_never().is_none());
        drop(grant);
        let grant = owner.request_replay().now_or_never().unwrap().unwrap();
        grant.retain(8.).unwrap();
        drop(grant);
        assert!(owner.is_idle());
    }

    #[test]
    fn bounded_requests_cannot_take_an_oversized_exclusive_v2_slot() {
        let shared = budget();
        assert!(shared.request_bounded(9).now_or_never().unwrap().is_err());
        assert_eq!(shared.pending(), 0);
        assert!(shared.request_bounded(8).now_or_never().unwrap().is_ok());
        assert!(shared.request(9.).now_or_never().unwrap().is_ok());
    }

    #[test]
    fn first_cancellation_rejects_waiters_and_future_work_but_preserves_grants() {
        let owner = budget();
        let peer = owner.clone();
        let admitted = peer.request(8.);
        let waiting = owner.exclusive();
        assert_eq!(peer.pending(), 1);
        owner.cancel("closed".into());
        peer.cancel("later".into());
        assert_eq!(peer.pending(), 0);
        assert_eq!(
            waiting.now_or_never().unwrap().err().as_deref(),
            Some("closed")
        );
        assert_eq!(
            peer.request(1.).now_or_never().unwrap().err().as_deref(),
            Some("closed")
        );
        assert_eq!(peer.create_cache(8).err().as_deref(), Some("closed"));
        let active = admitted.now_or_never().unwrap().unwrap();
        active.retain(9.).unwrap();
        active.release();
        assert_eq!(owner.inner.borrow().reserved(), 0.);
    }

    #[test]
    fn caches_share_capacity_but_only_reuse_their_own_vault_and_metadata() {
        let owner = budget();
        let a = owner.create_cache(8).unwrap();
        let b = owner.clone().create_cache(8).unwrap();
        a.put("vault", "id", "metadata", &vec![1; 4]);
        b.put("vault", "id", "metadata", &vec![2; 4]);
        assert_eq!(a.get("vault", "id", "metadata"), Some(vec![1; 4]));
        assert_eq!(a.get("other", "id", "metadata"), None);
        assert_eq!(a.get("vault", "other", "metadata"), None);
        assert_eq!(owner.inner.borrow().reserved(), 8.);
        drop(a);
        assert_eq!(owner.inner.borrow().reserved(), 4.);
        assert_eq!(b.get("vault", "id", "metadata"), Some(vec![2; 4]));
        b.forget("id");
        assert_eq!(owner.inner.borrow().reserved(), 0.);
    }

    #[test]
    fn cancellation_evicts_ciphertext_and_late_writes_cannot_repopulate_it() {
        let owner = budget();
        let cache = owner.create_cache(8).unwrap();
        cache.put("vault", "id", "metadata", &vec![1; 4]);
        owner.cancel("closed".into());
        assert_eq!(cache.get("vault", "id", "metadata"), None);
        cache.put("vault", "id", "metadata", &vec![2; 4]);
        assert_eq!(cache.get("vault", "id", "metadata"), None);
        assert_eq!(owner.inner.borrow().reserved(), 0.);
    }

    #[test]
    fn exclusive_admission_waits_for_the_last_reservation_clone() {
        let owner = budget();
        let active = owner.request(0.).now_or_never().unwrap().unwrap();
        let clone = active.clone();
        let mut exclusive = Box::pin(owner.exclusive());
        drop(active);
        assert!(exclusive.as_mut().now_or_never().is_none());
        drop(clone);
        exclusive.now_or_never().unwrap().unwrap();
        assert_eq!(owner.inner.borrow().reserved(), 0.);
    }

    #[test]
    fn individual_cache_caps_and_shared_admission_apply_together() {
        let owner = budget();
        let small = owner.create_cache(3).unwrap();
        let large = owner.create_cache(8).unwrap();
        let disabled = owner.create_cache(0).unwrap();
        disabled.put("v", "a", "m", &vec![1]);
        small.put("v", "a", "m", &vec![1; 4]);
        assert_eq!(owner.inner.borrow().reserved(), 0.);
        small.put("v", "a", "m", &vec![1; 3]);
        large.put("v", "b", "m", &vec![2; 5]);
        assert_eq!(owner.inner.borrow().reserved(), 8.);
        let lease = owner.request(3.).now_or_never().unwrap().unwrap();
        assert_eq!(small.get("v", "a", "m"), None);
        assert_eq!(large.get("v", "b", "m"), Some(vec![2; 5]));
        assert_eq!(large.get("v", "b", "changed"), None);
        lease.retain(4.).unwrap();
        assert_eq!(large.get("v", "b", "m"), None);
        assert_eq!(owner.inner.borrow().reserved(), 4.);
    }

    #[test]
    fn rejected_growth_does_not_consume_bytes_or_evict_ciphertext() {
        let owner = budget();
        let cache = owner.create_cache(6).unwrap();
        cache.put("v", "a", "m", &vec![1; 6]);
        let lease = owner.request(2.).now_or_never().unwrap().unwrap();
        for n in [-1., 0.5, f64::NAN, f64::INFINITY, (1u64 << 53) as f64] {
            assert!(lease.retain(n).is_err());
        }
        lease.retain(2.).unwrap();
        assert_eq!(cache.get("v", "a", "m"), Some(vec![1; 6]));
        assert_eq!(owner.inner.borrow().reserved(), 8.);
        lease.release();
        assert!(lease.retain(1.).is_err());
        assert_eq!(owner.inner.borrow().reserved(), 6.);
    }
}
