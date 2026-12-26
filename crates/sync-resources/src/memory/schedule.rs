//! Live capacity and grant accounting. Selection sees an immutable
//! snapshot. Only a successful reservation advances fairness history.
use super::{
    Policy, ResourceLimits, ResourceProfile, SchedulingTargets, admission::Slot, pipeline::Flow,
};
pub(super) use ready::Kind;
pub use ready::{Priority, Purpose, ResourceUsage, Stage, Work};
use sync_scheduler::ready::{self, Capacity, Selector};
pub(super) type Descriptor = ready::Descriptor<Policy>;
pub(super) type Turn = std::rc::Rc<Descriptor>;
pub(super) type Waiter = ready::Waiter<Policy, Slot>;
pub(super) type Waiting = ready::Waiting<Policy, Slot>;

impl ready::Class for Policy {
    #[inline]
    fn bulk(self) -> bool {
        self.bulk()
    }
    #[inline]
    fn exclusive(self) -> bool {
        self == Self::Exclusive
    }
}

impl Policy {
    pub(super) fn for_purpose(purpose: Purpose, bytes: u64, limits: ResourceLimits) -> Self {
        if matches!(purpose, Purpose::Note | Purpose::Control) && bytes <= limits.protected_bytes {
            Self::Protected
        } else {
            Self::Bulk
        }
    }
}

pub(super) struct Schedule {
    pub profile: ResourceProfile,
    pub limits: ResourceLimits,
    pub targets: SchedulingTargets,
    pub local: Option<Box<super::tuning::Controller>>,
    pub planning: Option<std::sync::Arc<std::sync::Mutex<super::PlanningMetrics>>>,
    pub http: sync_scheduler::http::Controller,
    pub blocks: sync_scheduler::blocks::Controller,
    pub baseline: SchedulingTargets,
    pub manual_blocks: bool,
    pub used: ResourceUsage,
    pub flow: Flow,
    pub selector: Selector,
    pub producers: ready::Producers<Policy>,
}

impl Schedule {
    pub fn new(profile: ResourceProfile, limits: ResourceLimits) -> Self {
        let baseline = limits.initial_targets(profile);
        Self {
            profile,
            limits,
            targets: baseline,
            baseline,
            manual_blocks: false,
            local: None,
            planning: None,
            http: Default::default(),
            blocks: Default::default(),
            used: ResourceUsage::default(),
            flow: Flow::default(),
            selector: Selector::default(),
            producers: ready::Producers::default(),
        }
    }

    fn available(&self) -> ResourceUsage {
        let targets = self.targets;
        // A resource draining above target must not stall unrelated stages.
        ResourceUsage {
            cpu: targets.cpu_jobs.saturating_sub(self.used.cpu),
            disk: targets.disk_reads.saturating_sub(self.used.disk),
            http: targets.http_requests.saturating_sub(self.used.http),
            bulk_http: (targets.http_requests - 1)
                .max(1)
                .saturating_sub(self.used.bulk_http),
        }
    }

    pub fn notify_space(&mut self, wake: &mut Vec<std::task::Waker>) {
        // With no lookahead a producer can only start immediately. Leave
        // its waker armed until the permits fit or a queue slot opens.
        let full = self.flow.usage.waiting >= self.targets.lookahead;
        self.flow.notify_space(wake, full.then(|| self.available()));
    }

    pub fn capacity(&self, reserved: f64, bulk: f64, idle: bool, exclusive: bool) -> Capacity {
        Capacity {
            permits: self.available(),
            free: self.limits.bytes as f64 - reserved,
            bulk_free: (self.limits.bytes - self.limits.protected_bytes) as f64 - bulk,
            protected_free: self.limits.protected_bytes as f64 - (reserved - bulk),
            idle,
            exclusive,
        }
    }

    /// If both requests can run now there is no reason to delay either.
    pub fn compete(&self, a: &Descriptor, b: &Descriptor, capacity: Capacity) -> bool {
        let mut cost = a.cost();
        cost.acquire(b.cost());
        a.policy == Policy::Exclusive
            || b.policy == Policy::Exclusive
            || !cost.fits(capacity.permits)
            || a.bytes + b.bytes > capacity.free
            || (a.policy.bulk() && b.policy.bulk() && a.bytes + b.bytes > capacity.bulk_free)
            || (a.kind == Kind::Payload
                && b.kind == Kind::Payload
                && a.policy.bulk() == b.policy.bulk()
                && self.flow.remaining(b, self.targets) < 2)
    }

    pub fn permits_fit(&self, waiter: &Descriptor) -> bool {
        waiter.cost().fits(self.available())
            && (waiter.kind != Kind::Payload || self.flow.remaining(waiter, self.targets) != 0)
    }

    pub fn admit(&mut self, waiter: &Descriptor) {
        if waiter.kind == Kind::Payload {
            self.flow.usage.waiting -= 1;
            self.flow.acquire(waiter.policy);
        }
        self.used.acquire(waiter.cost());
        self.selector.admitted(waiter);
    }
}
