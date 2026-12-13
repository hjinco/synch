use std::{cell::RefCell, rc::Rc};

type Slot<T> = Rc<RefCell<Option<T>>>;

/// Concurrent callers share the scheduled replay. Only a complete replay
/// stays cached. Replacing the slot isolates late completions from a new run.
pub struct ReplayGate<T> {
    current: RefCell<Option<(u64, Slot<T>)>>,
}

impl<T> Default for ReplayGate<T> {
    fn default() -> Self {
        Self {
            current: RefCell::new(None),
        }
    }
}

impl<T: Clone + 'static> ReplayGate<T> {
    pub fn invalidate(&self, epoch: u64) {
        let mut current = self.current.borrow_mut();
        if current.as_ref().is_some_and(|(e, _)| *e == epoch) {
            current.take();
        }
    }

    /// The executor must schedule the future for a later poll.
    pub fn start<E: 'static>(
        &self,
        epoch: u64,
        work: impl Future<Output = Result<bool, E>> + 'static,
        schedule: impl FnOnce(std::pin::Pin<Box<dyn Future<Output = Result<(), E>>>>) -> T,
    ) -> T {
        let slot = {
            let mut current = self.current.borrow_mut();
            if current.as_ref().is_none_or(|(e, _)| *e != epoch) {
                *current = Some((epoch, Rc::default()));
            }
            current.as_ref().unwrap().1.clone()
        };
        if let Some(task) = slot.borrow().as_ref() {
            return task.clone();
        }
        let weak = Rc::downgrade(&slot);
        let task = schedule(Box::pin(async move {
            let result = work.await;
            if !matches!(result, Ok(true))
                && let Some(slot) = weak.upgrade()
            {
                slot.borrow_mut().take();
            }
            result.map(drop)
        }));
        slot.replace(Some(task.clone()));
        task
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;

    #[test]
    fn shares_work_and_only_caches_complete_replays() {
        let replay = ReplayGate::default();
        for (i, result) in [Err("failed"), Ok(false), Ok(true)].into_iter().enumerate() {
            let mut pending = None;
            assert_eq!(
                replay.start(1, std::future::ready(result), |f| {
                    pending = Some(f);
                    i
                }),
                i
            );
            assert_eq!(
                replay.start(1, async { Ok::<_, ()>(true) }, |_| panic!()),
                i
            );
            assert_eq!(pending.unwrap().now_or_never().unwrap(), result.map(drop));
        }
        assert_eq!(
            replay.start(1, async { Ok::<_, ()>(true) }, |_| panic!()),
            2
        );
    }

    #[test]
    fn invalidation_and_store_changes_isolate_late_failures() {
        let replay = ReplayGate::default();
        let mut old = None;
        replay.start(1, async { Err("old") }, |f| {
            old = Some(f);
            1
        });
        replay.invalidate(1);
        let mut new = None;
        replay.start(1, async { Ok::<_, ()>(true) }, |f| {
            new = Some(f);
            2
        });
        new.unwrap().now_or_never().unwrap().unwrap();
        assert_eq!(old.unwrap().now_or_never().unwrap(), Err("old"));
        assert_eq!(
            replay.start(1, async { Ok::<_, ()>(true) }, |_| panic!()),
            2
        );
        assert_eq!(replay.start(2, async { Ok::<_, ()>(true) }, |_| 3), 3);
        replay.invalidate(1);
        assert_eq!(
            replay.start(2, async { Ok::<_, ()>(true) }, |_| panic!()),
            3
        );
    }
}
