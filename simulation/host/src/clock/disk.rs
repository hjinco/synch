use super::{
    Clock, Lane,
    queue::{Permit, Queue},
};
use std::cell::Cell;

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DiskModel {
    pub read_bytes_per_second: Option<u64>,
    pub write_bytes_per_second: Option<u64>,
    pub iops: Option<u32>,
    pub queue_depth: Option<usize>,
}

impl DiskModel {
    pub(super) fn valid(&self) -> bool {
        self.read_bytes_per_second != Some(0)
            && self.write_bytes_per_second != Some(0)
            && self.iops.is_none_or(|n| (1..=1_000_000).contains(&n))
            && self.queue_depth.is_none_or(|n| (1..=1024).contains(&n))
    }
}

pub(super) struct Disk {
    slots: Option<Queue>,
    issuer: Option<Queue>,
    next: Cell<f64>,
    model: DiskModel,
}

impl Disk {
    pub(super) fn new(model: DiskModel) -> Self {
        Self {
            slots: model.queue_depth.map(Queue::new),
            issuer: model.iops.map(|_| Queue::new(1)),
            next: Cell::new(0.),
            model,
        }
    }

    pub(super) fn reset(&self) {
        assert!(self.slots.as_ref().is_none_or(Queue::idle));
        assert!(self.issuer.as_ref().is_none_or(Queue::idle));
        self.next.set(0.);
    }

    pub(super) async fn enter(&self, clock: &Clock) -> Option<Permit> {
        let slot = match &self.slots {
            Some(slots) => Some(slots.enter().await),
            None => None,
        };
        if let (Some(issuer), Some(iops)) = (&self.issuer, self.model.iops) {
            let _ticket = issuer.enter().await;
            let deadline = self.next.get();
            if deadline > clock.now() {
                clock
                    .wait_for(Lane::Timer, deadline - clock.now(), deadline)
                    .await;
            }
            // A cancelled waiter consumes no IOPS. Idle time creates no burst.
            self.next.set(clock.now() + 1000. / f64::from(iops));
        }
        slot
    }

    // Read and write operations contend for the same physical device.
    // Convert bytes into equivalent work at its reference rate before
    // the clock divides bandwidth evenly between active operations.
    pub(super) fn work(&self, bytes: usize, write: bool, reference: u64) -> f64 {
        let rate = if write {
            self.model.write_bytes_per_second
        } else {
            self.model.read_bytes_per_second
        };
        rate.map_or(bytes as f64, |bps| {
            bytes as f64 * reference as f64 / bps as f64
        })
    }
}
