//! Policies read a shared snapshot and return targets. The scheduler owns
//! validation, admission, fairness and the lifetime of existing grants.
use super::{ByteBudget, PipelineUsage, ResourceLimits, ResourceUsage};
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
    /// Use the full HTTP allowance. For adaptive budgets the original
    /// starting point is available as SchedulingSnapshot::baseline.
    pub fn fixed_targets(self) -> SchedulingTargets {
        SchedulingTargets {
            blocks: self.initial_blocks,
            lookahead: self.lookahead,
            cpu_jobs: self.cpu_jobs,
            disk_reads: self.disk_reads,
            http_requests: self.http_requests,
        }
    }
}

impl SchedulingTargets {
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
}

impl<B: Bytes + Clone, E> ByteBudget<B, E> {
    /// Cheap read for producers sizing the next scan or transfer batch.
    pub fn scheduling_targets(&self) -> Option<SchedulingTargets> {
        self.inner.borrow().fixed.as_ref().map(|s| s.targets)
    }

    /// Collect demand only when a policy samples it, even without metrics.
    pub fn scheduling_snapshot(&self) -> Option<SchedulingSnapshot> {
        let ledger = self.inner.borrow();
        let schedule = ledger.fixed.as_ref()?;
        let mut queued = ResourceUsage::default();
        for waiter in &ledger.waiting {
            queued.acquire(waiter.request.cost());
        }
        Some(SchedulingSnapshot {
            limits: schedule.limits,
            baseline: SchedulingTargets {
                http_requests: schedule
                    .adaptive
                    .as_ref()
                    .map_or(schedule.limits.http_requests, |a| a.seed),
                ..schedule.limits.fixed_targets()
            },
            targets: schedule.targets,
            active: schedule.used,
            queued,
            pipeline: schedule.flow.usage,
        })
    }
}

impl<B: Bytes + Clone, E: Clone> ByteBudget<B, E> {
    /// Apply one policy decision to every session on this budget. A lower
    /// target never revokes a grant. Recheck both waiters and producers
    /// before waking executors, which may re-enter the budget.
    pub fn set_scheduling_targets(&self, targets: SchedulingTargets) -> Result<(), E> {
        self.check()?;
        let limits = self
            .fixed_limits()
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
            let schedule = ledger.fixed.as_mut().unwrap();
            if schedule.targets == targets {
                return;
            }
            if manual
                && schedule.targets.http_requests != targets.http_requests
                && let Some(policy) = &mut schedule.adaptive
            {
                policy.reset();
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
