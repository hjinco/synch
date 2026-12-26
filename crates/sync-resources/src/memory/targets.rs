//! Policies read a shared snapshot and return targets. The scheduler owns
//! validation, admission, fairness and the lifetime of existing grants.
use super::{ByteBudget, PipelineUsage, ResourceLimits, ResourceProfile, ResourceUsage};
use sync_platform::Bytes;

/// Desired concurrency for new work. Byte ceilings and protected capacity
/// always come from the immutable profile, even during a policy change.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SchedulingTargets {
    pub blocks: u64,
    pub lookahead: u64,
    pub cpu_jobs: u64,
    pub disk_reads: u64,
    pub http_requests: u64,
}

impl ResourceLimits {
    /// Ten pages of 100 compact files at the same 48 MiB per page
    /// allowance used by the listing planner.
    pub fn wide_batches(self) -> bool {
        self.bytes >= 480 << 20
    }

    pub fn large_desktop_budget(self) -> bool {
        self.bytes >= super::DESKTOP_MAX_BYTES
    }

    pub(super) fn initial_targets(self, profile: super::ResourceProfile) -> SchedulingTargets {
        // Leave room for a waiting request when more block slots can be opened.
        let window = self.initial_blocks + self.lookahead;
        let seed = if self.initial_blocks < self.max_blocks {
            window - 1
        } else {
            window
        };
        SchedulingTargets {
            blocks: self.initial_blocks,
            lookahead: self.lookahead,
            cpu_jobs: self.cpu_jobs,
            disk_reads: self.disk_reads,
            http_requests: self.http_requests.min(profile.initial_http(self)).min(seed),
        }
    }
}

impl SchedulingTargets {
    /// Bound prepared files separately from the number of HTTP requests.
    /// A single request can serve several independent payloads.
    #[inline]
    pub fn file_window(self) -> u64 {
        self.blocks.saturating_add(self.lookahead)
    }

    /// A completed transfer can still hold its grants while publishing
    /// or committing. Leave room for the next group per HTTP slot and
    /// two more to expose demand as requests finish together.
    #[inline]
    pub fn batch_window(self, items: u64) -> u64 {
        if self.blocks == 1 || items < 2 {
            return self.file_window();
        }
        let group = items.min(ResourceProfile::MAX_BATCH_ITEMS as u64);
        let extra = self
            .http_requests
            .saturating_mul(2)
            .saturating_add(2)
            .saturating_mul(group);
        // Mobile has at most eight HTTP slots. On wider pipelines allow
        // extra groups to upload while the commit queue drains.
        // Each payload still needs its own byte reservation.
        let groups = if self.http_requests > 8 { 32 } else { 8 };
        self.file_window()
            .saturating_add(extra.min(groups * ResourceProfile::MAX_BATCH_ITEMS as u64))
    }

    #[inline]
    pub(super) fn max_batch_window(self) -> u64 {
        self.batch_window(ResourceProfile::MAX_BATCH_ITEMS as u64)
    }

    fn fits(self, limits: ResourceLimits) -> bool {
        (1..=limits.max_blocks).contains(&self.blocks)
            && (1..=limits.lookahead).contains(&self.lookahead)
            && (1..=limits.cpu_jobs).contains(&self.cpu_jobs)
            && (1..=limits.disk_reads).contains(&self.disk_reads)
            && (1..=limits.http_requests).contains(&self.http_requests)
    }
}

/// Permit demand is counted by resource. A read-and-hash needs both CPU
/// and disk. Queued work may also be waiting for bytes or a payload slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SchedulingSnapshot {
    pub limits: ResourceLimits,
    pub baseline: SchedulingTargets,
    pub targets: SchedulingTargets,
    pub active: ResourceUsage,
    pub queued: ResourceUsage,
    pub pipeline: PipelineUsage,
    pub transport: super::TransportUsage,
}

impl<B: Bytes + Clone, E> ByteBudget<B, E> {
    /// Cheap read for producers sizing the next scan or transfer batch.
    pub fn scheduling_targets(&self) -> Option<SchedulingTargets> {
        self.inner.borrow().schedule.as_ref().map(|s| s.targets)
    }

    /// Live file admission including payloads already sharing a request.
    pub fn preparation_window(&self) -> Option<u64> {
        let ledger = self.inner.borrow();
        let schedule = ledger.schedule.as_ref()?;
        let window = schedule.flow.window(schedule.targets);
        // A host can have a wide HTTP pool but limited memory.
        let groups = if schedule.limits.large_desktop_budget() {
            32
        } else if schedule.limits.wide_batches() {
            16
        } else {
            8
        };
        let ceiling =
            schedule.targets.file_window() + groups * ResourceProfile::MAX_BATCH_ITEMS as u64;
        Some(window.min(ceiling))
    }

    /// Live active and queued stages, independent of metrics collection.
    pub fn scheduling_snapshot(&self) -> Option<SchedulingSnapshot> {
        let ledger = self.inner.borrow();
        let schedule = ledger.schedule.as_ref()?;
        Some(SchedulingSnapshot {
            limits: schedule.limits,
            baseline: schedule.baseline,
            targets: schedule.targets,
            active: schedule.used,
            queued: ledger.waiting.demand(),
            pipeline: schedule.flow.usage,
            transport: schedule.flow.transport.usage(),
        })
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    /// Apply one policy decision to every session on this budget. A lower
    /// target never revokes a grant. Recheck both waiters and producers
    /// before waking executors, which may re-enter the budget.
    /// Changing the block width pins it until the baseline is restored.
    pub fn set_scheduling_targets(&self, targets: SchedulingTargets) -> Result<(), E> {
        self.check()?;
        let limits = self
            .resource_limits()
            .ok_or_else(|| (self.invalid)("Budget has no scheduler."))?;
        if !targets.fits(limits) {
            return Err((self.invalid)(
                "Scheduling targets must be positive and within profile limits.",
            ));
        }
        self.apply_targets(targets, true);
        Ok(())
    }

    pub(super) fn apply_targets(&self, targets: SchedulingTargets, manual: bool) {
        let wake = {
            let mut ledger = self.inner.borrow_mut();
            let schedule = ledger.schedule.as_mut().unwrap();
            if manual {
                if targets == schedule.baseline
                    || targets.blocks != schedule.targets.blocks
                    || targets.http_requests != schedule.targets.http_requests
                {
                    schedule.blocks = Default::default();
                }
                if targets == schedule.baseline {
                    schedule.manual_blocks = false;
                } else if targets.blocks != schedule.targets.blocks {
                    schedule.manual_blocks = true;
                }
            }
            if schedule.targets == targets {
                return;
            }
            if manual && schedule.targets.http_requests != targets.http_requests {
                schedule.http.reset();
            }
            let cpu_changed = schedule.targets.cpu_jobs != targets.cpu_jobs;
            let disk_changed = schedule.targets.disk_reads != targets.disk_reads;
            if manual
                && (cpu_changed || disk_changed)
                && let Some(local) = &mut schedule.local
            {
                local.reset(cpu_changed, disk_changed);
            }
            schedule.targets = targets;
            if let Some(metrics) = &mut ledger.metrics {
                if cpu_changed || disk_changed {
                    let local = metrics.local.get_or_insert_default();
                    local.cpu_changes += u64::from(cpu_changed);
                    local.disk_changes += u64::from(disk_changed);
                }
                let stats = metrics.scheduling.get_or_insert_default();
                stats.target_changes = stats.target_changes.saturating_add(1);
            }
            ledger.drain()
        };
        for waker in wake {
            waker.wake();
        }
    }
}
