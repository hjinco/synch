//! One serial drain per vault. Inputs received during an operation belong
//! to the next turn. A retry must restore the rest of the current turn too.
//! The host owns session lifetimes, timer deadlines, and the actual I/O.
use alloc::vec::Vec;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Work {
    Pull,
    Push,
    Both,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopReason {
    StorageQuotaExceeded,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Completed {
    Pull,
    Push {
        has_more: bool,
        should_pull_after_push: bool,
        stop_reason: Option<StopReason>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action<I> {
    Pull,
    Push { priority_entry_ids: Vec<I> },
    Stop { reason: StopReason },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Settled {
    Continue,
    AwaitLocal,
    Pending,
    Idle,
    Done,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct Requests {
    pub pull: bool,
    pub push: bool,
}

impl Requests {
    pub fn any(self) -> bool {
        self.pull || self.push
    }

    fn take_from(&mut self, other: &mut Self) {
        self.pull |= core::mem::take(&mut other.pull);
        self.push |= core::mem::take(&mut other.push);
    }
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Execution {
    #[default]
    Idle,
    Draining,
    RetryWait,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub enum Foreground {
    #[default]
    Idle,
    Listing,
    Saving,
}

/// IDs are opaque, including historical keys from before a protocol upgrade.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Turns<I> {
    pub(crate) execution: Execution,
    pub(crate) pending: Requests,
    pub(crate) running: Requests,
    pub(crate) priority: Vec<I>,
    pub(crate) foreground: Foreground,
}

impl<I: Clone> Turns<I> {
    pub fn idle(&self) -> bool {
        self.execution == Execution::Idle
    }

    pub fn draining(&self) -> bool {
        self.execution == Execution::Draining
    }

    pub fn pending(&self) -> Requests {
        self.pending
    }

    pub fn request(&mut self, work: Work) {
        self.pending.pull |= matches!(work, Work::Pull | Work::Both);
        self.pending.push |= matches!(work, Work::Push | Work::Both);
    }

    pub fn requeue(&mut self, priority: Option<Vec<I>>) {
        self.foreground = Foreground::Idle;
        if let Some(entries) = priority {
            self.priority = entries;
            self.request(Work::Push);
        }
        self.pending.take_from(&mut self.running);
    }

    /// Only a complete, gap-free listing prefix can give a save one turn.
    /// Never interrupt stale-base or ownership recovery.
    pub fn checkpoint(&mut self, has_saves: bool) -> bool {
        if self.foreground == Foreground::Listing && has_saves {
            self.running.push = true;
            self.pending.pull = true;
            self.foreground = Foreground::Saving;
        }
        self.pull_paused()
    }

    pub fn pull_paused(&self) -> bool {
        self.foreground == Foreground::Saving
    }

    pub fn yield_push(&self) -> bool {
        self.pending.pull && !self.pull_paused()
    }

    fn pulling(&self) -> bool {
        // Recovery may require the owner of a local path to publish first.
        self.running.pull && (!self.running.push || self.priority.is_empty())
    }

    fn next(&self) -> Option<Action<I>> {
        if self.pulling() {
            Some(Action::Pull)
        } else if self.running.push {
            Some(Action::Push {
                priority_entry_ids: self.priority.clone(),
            })
        } else {
            None
        }
    }

    pub fn begin(&mut self) -> Option<Action<I>> {
        if !self.pending.any() || self.running.any() {
            return None;
        }
        self.execution = Execution::Draining;
        self.running.take_from(&mut self.pending);
        self.foreground = if self.running.pull && self.priority.is_empty() {
            Foreground::Listing
        } else {
            Foreground::Idle
        };
        self.next()
    }

    pub fn advance(&mut self, completed: Completed) -> Option<Action<I>> {
        match completed {
            Completed::Pull if self.pulling() => {
                self.running.pull = false;
                if self.foreground == Foreground::Listing {
                    self.foreground = Foreground::Idle;
                }
            }
            Completed::Push {
                has_more,
                should_pull_after_push,
                stop_reason,
            } if self.running.push && !self.pulling() => {
                self.running.push = false;
                self.foreground = Foreground::Idle;
                if !has_more {
                    self.priority.clear();
                }
                if let Some(reason) = stop_reason {
                    return Some(Action::Stop { reason });
                }
                self.pending.push |= has_more;
                self.running.pull |= should_pull_after_push;
            }
            _ => return None,
        }
        self.next()
    }

    /// Check again before announcing idle. Notifications can arrive after
    /// the last completion and before the host asks to settle.
    pub fn settle(
        &mut self,
        live: bool,
        retrying: bool,
        blocked: bool,
        debounced: bool,
    ) -> Settled {
        if self.pending.any() && !retrying && !blocked {
            return Settled::Continue;
        }
        self.execution = if retrying {
            Execution::RetryWait
        } else {
            Execution::Idle
        };
        if live && !self.pending.any() && !retrying && !debounced {
            Settled::Idle
        } else {
            Settled::Done
        }
    }
}
