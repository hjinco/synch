//! Only the first active remote operation publishes progress. Local work
//! postpones the whole-vault baseline until all operations have finished.
use std::collections::BTreeMap;

pub fn percent(completed: f64, total: f64, known: bool) -> Option<f64> {
    (known && total > 0.0).then(|| (completed / total * 100.0).floor())
}

enum Activity<T> {
    Local,
    Remote(Option<T>),
}

pub struct Activities<T> {
    next: u32,
    active: BTreeMap<u32, Activity<T>>,
}

impl<T> Default for Activities<T> {
    fn default() -> Self {
        Self {
            next: 0,
            active: BTreeMap::new(),
        }
    }
}

impl<T> Activities<T> {
    pub fn begin(&mut self, remote: bool) -> u32 {
        let id = self.next;
        self.next += 1;
        self.active.insert(
            id,
            if remote {
                Activity::Remote(None)
            } else {
                Activity::Local
            },
        );
        id
    }
    pub fn idle(&self) -> bool {
        self.active.is_empty()
    }

    fn visible(&self) -> Option<(u32, Option<&T>)> {
        self.active
            .iter()
            .find_map(|(&id, activity)| match activity {
                Activity::Local => None,
                Activity::Remote(progress) => Some((id, progress.as_ref())),
            })
    }

    pub fn report(&mut self, id: u32, progress: T) -> bool {
        let Some(Activity::Remote(last)) = self.active.get_mut(&id) else {
            return false;
        };
        *last = Some(progress);
        self.visible().is_some_and(|(visible, _)| visible == id)
    }

    pub fn finish(&mut self, id: u32) -> Option<&T> {
        let visible = self.visible().is_some_and(|(current, _)| current == id);
        self.active.remove(&id);
        if visible { self.visible()?.1 } else { None }
    }
}
