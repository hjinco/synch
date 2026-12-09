//! Only the first active remote operation publishes progress. Local work
//! postpones the whole-vault baseline until all operations have finished.
use crate::pull::Progress;
use serde::Serialize;
use std::collections::BTreeMap;

pub fn percent(completed: f64, total: f64, known: bool) -> Option<f64> {
    (known && total > 0.0).then(|| (completed / total * 100.0).floor())
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Local,
    Push,
    Pull,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Update {
    direction: Kind,
    #[serde(flatten)]
    progress: Progress,
}

#[derive(Default)]
pub struct Activities {
    next: u64,
    refresh: u64,
    active: BTreeMap<u64, (Kind, Option<Progress>)>,
}

impl Activities {
    pub fn begin(&mut self, kind: Kind) -> u64 {
        self.next += 1;
        self.active.insert(self.next, (kind, None));
        self.next
    }

    /// Only the latest whole-vault read may publish, and only while idle.
    pub fn refresh(&mut self) -> u64 {
        self.refresh += 1;
        self.refresh
    }

    pub fn can_publish(&self, refresh: u64) -> bool {
        self.refresh == refresh && self.active.is_empty()
    }

    fn visible(&self) -> Option<u64> {
        self.active
            .iter()
            .find(|(_, (kind, _))| *kind != Kind::Local)
            .map(|(&id, _)| id)
    }

    fn current(&self) -> Option<Update> {
        let &(direction, progress) = self.active.get(&self.visible()?)?;
        Some(Update {
            direction,
            progress: progress?,
        })
    }

    pub fn report(&mut self, id: u64, progress: Progress) -> Option<Update> {
        let (direction, last) = self.active.get_mut(&id)?;
        *last = Some(progress);
        let direction = *direction;
        (self.visible() == Some(id)).then_some(Update {
            direction,
            progress,
        })
    }

    pub fn finish(&mut self, id: u64) -> Option<Update> {
        let visible = self.visible() == Some(id);
        self.active.remove(&id);
        if visible { self.current() } else { None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn progress(completed_entries: usize) -> Progress {
        Progress {
            total_known: true,
            completed_entries,
            total_entries: 5,
        }
    }

    #[test]
    fn hands_off_to_the_latest_report_and_ignores_late_reports() {
        let mut activities = Activities::default();
        let pull = activities.begin(Kind::Pull);
        let push = activities.begin(Kind::Push);
        assert_eq!(
            activities.report(pull, progress(1)).unwrap().direction,
            Kind::Pull
        );
        assert_eq!(activities.report(push, progress(2)), None);
        assert_eq!(activities.report(push, progress(3)), None);
        assert_eq!(
            activities.finish(pull),
            Some(Update {
                direction: Kind::Push,
                progress: progress(3)
            })
        );
        assert_eq!(activities.report(pull, progress(4)), None);
        assert_eq!(activities.finish(push), None);
    }

    #[test]
    fn local_work_defers_the_baseline_without_hiding_remote_progress() {
        let mut activities = Activities::default();
        let local = activities.begin(Kind::Local);
        let pull = activities.begin(Kind::Pull);
        assert!(activities.report(pull, progress(1)).is_some());
        assert_eq!(activities.finish(local), None);
        let read = activities.refresh();
        assert!(!activities.can_publish(read));
        activities.finish(pull);
        let latest = activities.refresh();
        assert!(!activities.can_publish(read));
        assert!(activities.can_publish(latest));
    }

    #[test]
    fn a_new_activity_blocks_a_pending_baseline_read() {
        let mut activities = Activities::default();
        let read = activities.refresh();
        activities.begin(Kind::Pull);
        assert!(!activities.can_publish(read));
    }
}
