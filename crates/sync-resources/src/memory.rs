//! Byte admission is shared by transfers, hashing, recovery and optional caches.
use std::collections::HashMap;

mod adaptive;
pub use adaptive::HttpSample;
mod profile;
pub use profile::{ResourceLimits, ResourceProfile};
mod schedule;
use schedule::{Kind, Schedule, Waiter, Waiting};
pub use schedule::{Priority, Purpose, ResourceUsage, Stage, Work};
mod targets;
pub use targets::{SchedulingSnapshot, SchedulingTargets};
mod transport;
pub use transport::{BatchMember, BlockSlot, TransportUsage};
mod pipeline;
pub use pipeline::{Pipeline, PipelineUsage};
mod tuning;
pub use tuning::{LocalMetrics, LocalTuning, PlanningMetrics, PlanningReads};
mod local;
pub use local::LocalStages;
mod stages;
pub use stages::{Completion, StageGrant, StageOutcome, StageQueue};
mod admission;
use admission::{Lease, SharedBudget};
mod buffer;
pub use buffer::{Charged, Hold};
mod shared;
pub use shared::{BufferCache, ByteBudget, ContentReservation, ReadWindow};
pub type CiphertextCache<B, E> = BufferCache<B, E>;
mod cache;
use cache::Cache;
use cache::CacheId;

/// Memory held by an active content operation. If the handle is cloneable,
/// releasing it invalidates every clone, including those held by suspended work.
pub trait Reservation {
    type Error;
    /// Account for additional live bytes. Legacy v2 operations may outgrow
    /// their estimate. Bounded operations must acquire capacity first.
    fn retain(&self, bytes: f64) -> Result<(), Self::Error>;
    /// Uncommitted capacity for the next sequential read. Legacy grants
    /// can grow after reading and have no fixed remaining capacity.
    fn remaining(&self) -> Option<u64> {
        None
    }
    /// A detached host job must keep its own hold until it drops its bytes.
    fn pin(&self) -> Result<Hold, Self::Error>;
    fn release(&self);
}

const MOBILE_MAX_BYTES: u64 = 1 << 30;
const DESKTOP_MAX_BYTES: u64 = 4 << 30;

pub fn budget(total: Option<f64>, mobile: bool) -> f64 {
    let Some(total) = total.filter(|n| n.is_finite() && *n > 0.0) else {
        return if mobile {
            (256_u64 << 20) as f64
        } else {
            (512_u64 << 20) as f64
        };
    };
    let (share, ceiling) = if mobile {
        (0.1, MOBILE_MAX_BYTES)
    } else if total < (8_u64 << 30) as f64 {
        (0.2, 512 << 20)
    } else {
        (0.2, DESKTOP_MAX_BYTES)
    };
    (total * share).floor().clamp(1.0, ceiling as f64)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Policy {
    /// Only v2 may charge growth after allocation.
    LegacyV2,
    /// A strict grant, independent of whether the host can stream the input.
    Bounded,
    /// A scheduled note or control job must remain small across growth.
    Protected,
    /// A strict grant that also leaves the protected allowance available.
    Bulk,
    /// A required whole file, fully priced before admission.
    Exclusive,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Bounded,
    Legacy,
    Exclusive,
}

impl Policy {
    #[inline]
    fn bulk(self) -> bool {
        matches!(self, Self::Bulk | Self::Exclusive)
    }

    fn count(self, bytes: f64) -> Result<f64, &'static str> {
        if !bytes.is_finite() || bytes < 0.0 {
            return Err("Byte reservations must be finite and non-negative.");
        }
        if self != Self::LegacyV2
            && (bytes.fract() != 0.0 || bytes > sync_platform::MAX_SAFE_INTEGER as f64)
        {
            return Err("Bounded reservations require a safe integer byte count.");
        }
        Ok(bytes.floor())
    }
}

/// Point-in-time accounting. Retained bytes are part of the active
/// reservations. Cached ciphertext is counted separately and is evictable.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MemoryUsage {
    pub reserved: f64,
    pub retained: f64,
    pub cached: f64,
    pub pending: usize,
}

/// Aggregate elapsed milliseconds. No file, session or vault identifiers.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageTiming {
    pub calls: u64,
    pub wait_ms: f64,
    pub service_ms: f64,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StageTimings {
    pub cpu: StageTiming,
    pub disk: StageTiming,
    pub read_and_hash: StageTiming,
    pub http: StageTiming,
}

/// Independent high-water marks across all queues sharing the budget.
/// A combined read and hash contributes to both CPU and disk peaks.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SchedulingMetrics {
    /// Zero-byte continuations admitted without creating a waiting ticket.
    pub handoffs: u64,
    pub peak_cpu_jobs: u64,
    pub peak_disk_reads: u64,
    pub peak_http_requests: u64,
    pub peak_bulk_http_requests: u64,
    pub peak_bulk_payloads: u64,
    pub peak_protected_payloads: u64,
    pub peak_waiting_payloads: u64,
    pub target_changes: u64,
}

impl SchedulingMetrics {
    fn observe(&mut self, schedule: &Schedule) {
        let active = schedule.used;
        let flow = schedule.flow.usage;
        self.peak_cpu_jobs = self.peak_cpu_jobs.max(active.cpu);
        self.peak_disk_reads = self.peak_disk_reads.max(active.disk);
        self.peak_http_requests = self.peak_http_requests.max(active.http);
        self.peak_bulk_http_requests = self.peak_bulk_http_requests.max(active.bulk_http);
        self.peak_bulk_payloads = self.peak_bulk_payloads.max(flow.bulk);
        self.peak_protected_payloads = self.peak_protected_payloads.max(flow.protected);
        self.peak_waiting_payloads = self.peak_waiting_payloads.max(flow.waiting);
    }
}

/// Local, cumulative measurements for one shared budget. Peaks reflect
/// simultaneous charges after eviction, including legacy overages.
#[derive(Clone, Copy, Debug, Default, PartialEq, serde::Serialize)]
pub struct AdmissionMetrics {
    /// Reserved plus cached bytes. Retained bytes are already reserved.
    #[serde(rename = "peakChargedBytes")]
    pub peak_charged: f64,
    #[serde(rename = "peakRetainedBytes")]
    pub peak_retained: f64,
    #[serde(rename = "peakPendingAdmissions")]
    pub peak_pending: usize,
    /// Highest excess above the ceiling during legacy v2 work.
    #[serde(rename = "peakLegacyOverageBytes")]
    pub peak_legacy_overage: f64,
    /// Highest planned whole-file charge in excess of the ceiling.
    #[serde(rename = "peakExclusiveOverageBytes")]
    pub peak_exclusive_overage: f64,
    /// New reservations, including those granted from the queue.
    #[serde(rename = "admissionGrants")]
    pub grants: u64,
    /// Requests that entered the queue, counted once regardless of polls.
    #[serde(rename = "admissionWaits")]
    pub waits: u64,
    /// Queued requests dropped or cancelled before grant.
    #[serde(rename = "admissionCancellations")]
    pub cancellations: u64,
    /// Ciphertext entries reclaimed under shared or per-cache pressure.
    #[serde(rename = "cacheEvictions")]
    pub evictions: u64,
    #[serde(rename = "stageTimings", skip_serializing_if = "Option::is_none")]
    pub stage_timings: Option<StageTimings>,
    /// Omitted until stage activity or a target change is observed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduling: Option<SchedulingMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<LocalMetrics>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub planning: Option<PlanningMetrics>,
}

/// K identifies the scope in which V can be reused.
/// Queued work can wait on bytes, the bulk allowance or a change of policy.
struct Budget<K, V> {
    limit: f64,
    default_policy: Policy,
    mode: Mode,
    bulk_reserved: f64,
    schedule: Option<Box<Schedule>>,
    reserved: f64,
    retained: f64,
    active: usize,
    waiting: Waiting,
    caches: HashMap<CacheId, Cache<K, V>>,
    metrics: Option<Box<AdmissionMetrics>>,
    next: u64,
}

impl<K: PartialEq, V> Budget<K, V> {
    fn new(limit: f64, policy: Policy) -> Result<Self, &'static str> {
        let limit = policy.count(limit)?;
        // Every budget can serve bounded work. At 2^53, adding a single
        // byte would round back to the ceiling and silently admit it.
        if limit > sync_platform::MAX_SAFE_INTEGER as f64 {
            return Err("The byte budget exceeds the safe integer range.");
        }
        Ok(Self {
            limit,
            default_policy: policy,
            mode: Mode::Bounded,
            bulk_reserved: 0.,
            schedule: None,
            reserved: 0.0,
            retained: 0.0,
            active: 0,
            waiting: Waiting::default(),
            caches: HashMap::new(),
            metrics: None,
            next: 0,
        })
    }

    fn bulk_limit(&self) -> f64 {
        self.schedule.as_ref().map_or(self.limit, |schedule| {
            (schedule.limits.bytes - schedule.limits.protected_bytes) as f64
        })
    }

    fn validate_request(&self, bytes: f64, policy: Policy) -> Result<f64, &'static str> {
        let bytes = policy.count(bytes)?;
        if policy == Policy::Protected && bytes > self.limit - self.bulk_limit() {
            return Err("Reclassify work exceeding the protected byte allowance.");
        }
        if policy == Policy::Bulk && bytes > self.bulk_limit() {
            return Err("Reservation exceeds the bulk byte allowance.");
        }
        // A whole file can run alone above the normal RAM share, but
        // cannot exceed the platform ceiling even with an empty queue.
        if policy == Policy::Exclusive
            && self
                .schedule
                .as_ref()
                .is_some_and(|s| bytes > s.profile.max_bytes() as f64)
        {
            return Err("Reservation exceeds the device memory ceiling.");
        }
        if !matches!(policy, Policy::LegacyV2 | Policy::Exclusive) && bytes > self.limit {
            return Err("Reservation exceeds the byte budget.");
        }
        Ok(bytes)
    }

    pub fn exclusive_size(&self) -> f64 {
        self.limit + 1.0
    }

    pub fn reserved(&self) -> f64 {
        self.reserved + self.cached_bytes()
    }

    pub fn pending(&self) -> usize {
        self.waiting.len()
    }

    // Only transitions that can increase the charge need to sample it.
    // Avoid scanning the caches when measurements are disabled.
    fn record_charge(&mut self) {
        if self.metrics.is_none() {
            return;
        }
        let charged = self.reserved();
        let metrics = self.metrics.as_mut().unwrap();
        metrics.peak_charged = metrics.peak_charged.max(charged);
        let peak = match self.mode {
            Mode::Legacy => &mut metrics.peak_legacy_overage,
            Mode::Exclusive => &mut metrics.peak_exclusive_overage,
            Mode::Bounded => return,
        };
        *peak = peak.max(charged - self.limit);
    }

    fn record_schedule(&mut self) {
        if let (Some(metrics), Some(schedule)) = (&mut self.metrics, &self.schedule)
            && (schedule.used != ResourceUsage::default()
                || schedule.flow.usage != PipelineUsage::default())
        {
            metrics.scheduling.get_or_insert_default().observe(schedule);
        }
    }

    fn record_cancellations(&mut self, count: usize) {
        if let Some(metrics) = &mut self.metrics {
            metrics.cancellations = metrics.cancellations.saturating_add(count as u64);
        }
    }
}

#[cfg(test)]
mod budget_tests;

#[cfg(test)]
mod bounded_tests;

#[cfg(test)]
mod profile_tests;

#[cfg(test)]
mod metrics_tests;

#[cfg(test)]
mod buffer_tests;
