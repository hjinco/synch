//! Plan remote observations in listing order, then let independent file
//! workers run ahead. Each later decision consumes evidence from the host.
pub mod install;
pub mod merge;
pub mod rotation;

use super::{Planner, state::View};
use crate::{
    Policy,
    incoming::{Next, Plan, Snapshot},
    scheduler::pull::Run,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Listed {
    Deleted,
    UnpricedWhole,
    Live,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Open {
    Stale,
    Defer,
    ResumeClaim,
    Delete,
    InspectExclusion,
    Authenticate,
}

impl Run {
    pub fn open(
        &self,
        entry: &str,
        revision: u64,
        head: Listed,
        recovering: bool,
        claim: bool,
    ) -> Open {
        if self.stale(entry, revision) {
            Open::Stale
        } else if recovering {
            Open::Defer
        } else if claim {
            Open::ResumeClaim
        } else {
            match head {
                Listed::Deleted => Open::Delete,
                Listed::UnpricedWhole => Open::InspectExclusion,
                Listed::Live => Open::Authenticate,
            }
        }
    }
}

pub struct Comparison<M> {
    pub view: View,
    pub same_digest: bool,
    pub previous_length: Option<u64>,
    pub incoming_length: Option<u64>,
    pub merge: Option<M>,
}

impl Planner {
    /// Settle journal replays, partial observations and authenticated
    /// tombstones first. Only parse a three-way comparison when necessary.
    pub fn change<M>(
        snapshot: Snapshot,
        compare: impl FnOnce() -> Result<Comparison<M>, &'static str>,
    ) -> Result<Plan<M>, &'static str> {
        let comparison = match snapshot.inspect() {
            Next::Planned(plan) => return Ok(plan),
            Next::Compare(comparison) => comparison,
        };
        let fact = compare()?;
        let policy = Policy {
            merge_text: fact.merge.is_some(),
            ..Policy::default()
        };
        let resolution = fact
            .view
            .compare(policy)
            .map_err(|_| "Invalid incoming observation")?;
        comparison
            .resolve(
                resolution,
                fact.same_digest,
                fact.previous_length,
                fact.incoming_length,
                fact.merge,
            )
            .map_err(|_| "Inconsistent move length")
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Checkpoint {
    Missing,
    Save {
        cursor: u64,
        incomplete_replica: bool,
    },
}

impl Run {
    pub fn checkpoint(
        &self,
        barriers: crate::scheduler::pull::Barriers,
        read_only: bool,
    ) -> Checkpoint {
        if barriers.missing || barriers.moves {
            return Checkpoint::Missing;
        }
        let (cursor, incomplete) = self.finish(barriers.deferred);
        Checkpoint::Save {
            cursor,
            incomplete_replica: read_only && (incomplete || barriers.replay),
        }
    }

    /// An early paged prefix is eligible only while the stream is open
    /// and every earlier identity, including delayed replays, is accounted for.
    pub fn prefix<const N: usize>(
        &self,
        barriers: crate::scheduler::pull::Barriers,
        prefixes: &mut crate::cursor::PullPrefixes<N>,
        index: usize,
    ) -> Option<u64> {
        if self.paused() || !self.can_checkpoint(barriers) {
            return None;
        }
        prefixes.applied(index)
    }
}

/// Evidence taken after pricing the conflict name and before acquiring
/// resources. Missing history falls through to the same preservation plan.
pub struct Context {
    pub has_base: bool,
    pub live_payload: bool,
    pub managed_move: bool,
    pub replay: bool,
    pub merge_output: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Prepare<M> {
    Defer,
    Conflict { merge: Option<M>, align: bool },
    Ready,
}

impl<M: Copy> super::paths::Placement<M> {
    pub fn prepare(&self, context: Context) -> Prepare<M> {
        if context.managed_move {
            return Prepare::Defer;
        }
        match self.plan {
            Plan::Conflict { .. } if self.copy.is_none() => Prepare::Defer,
            Plan::Conflict { merge } if context.has_base && context.live_payload => {
                Prepare::Conflict {
                    merge,
                    align: self.align_before_copy(context.replay, context.merge_output),
                }
            }
            _ => Prepare::Ready,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Deferred<N, S> {
    Protect { name: N, then_scan: Option<S> },
    Scan(S),
    Wait,
}

impl Planner {
    /// Protect an existing edit before a further scan can outgrow its
    /// grant. A clean source may become dirty for the first time in a scan.
    pub fn deferred<N, S>(existing: Option<N>, scan: Option<S>) -> Deferred<N, S> {
        match (existing, scan) {
            (Some(name), then_scan) => Deferred::Protect { name, then_scan },
            (None, Some(scan)) => Deferred::Scan(scan),
            (None, None) => Deferred::Wait,
        }
    }
}
