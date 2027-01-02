//! Local replays use only branch inputs. Bytes, echoes and ownership
//! remain facts observed by the authenticated host.
use super::{Blocks, Detail, Host, StateRow, Subject, state_subject};
use crate::driver::trace::Project;
use crate::execution::projection::{Cast, mirror};
use sync_core::{incoming::Plan, installation as admission, planner::pull::install as check};
use sync_trace::evidence::pull::{self as t, Pull};
use sync_vault_store::RemoteRow;

mod change;
pub(in crate::transfer::v3) mod exchange;
mod recovery;
pub(in crate::transfer::v3) use change::{change, comparison};
pub(in crate::transfer::v3) use recovery::{admission, merge, recovery_input};

impl<H: Host, T> Blocks<'_, H, T> {
    pub(in crate::transfer::v3) fn pull_entry(&self, entry: Option<super::Id>, event: Pull) {
        let trace = self.coordinator.trace();
        if trace.enabled() {
            let file = entry.map(|id| id.to_string());
            trace.note(
                Subject {
                    file: file.as_deref(),
                    ..Subject::default()
                },
                || Detail::Pull(event),
            );
        }
    }
    pub(in crate::transfer::v3) fn writing(
        &self,
        state: &StateRow,
        path: &str,
        method: t::Method,
        to: Option<&str>,
    ) -> crate::execution::effects::Write<'_> {
        let scope = self.coordinator.trace();
        let subject = if scope.enabled() {
            state_subject(state).at(path)
        } else {
            Subject::default()
        };
        crate::execution::effects::Write::begin(scope, subject, method, to)
    }
    pub(in crate::transfer::v3) fn pull_state(
        &self,
        state: &StateRow,
        event: impl FnOnce() -> Pull,
    ) -> Option<u64> {
        let trace = self.coordinator.trace();
        if !trace.enabled() {
            return None;
        }
        trace.note(state_subject(state), || Detail::Pull(event()))
    }
    pub(in crate::transfer::v3) fn pull_row(
        &self,
        row: &RemoteRow,
        event: impl FnOnce() -> Pull,
    ) -> Option<u64> {
        self.coordinator.trace().note(
            Subject {
                path: row.path.as_deref(),
                ..Subject::file(&row.entry_id)
            },
            || Detail::Pull(event()),
        )
    }
}

mirror! {
    admission::Base => t::Base { Earlier, Direct, Same, Later }
    admission::Known => t::Known { New, Target, Older, SameOrNewer }
    admission::Occupant => t::Occupant { Clean, MatchesTarget, EditOfTarget, ExactEcho, OtherEdit }
    check::Live => t::Live { Unverified, Target, Prior, Different }
    check::Occupied => t::Displaced { Defer, Retire, CheckVacancy }
}

pub(in crate::transfer::v3) fn installation(
    base: Result<admission::Base, admission::Conflict>,
    known: admission::Known,
    local: admission::Occupant,
    result: Result<admission::Install, admission::Conflict>,
) -> Pull {
    let (Ok(base), Ok(step)) = (base, result) else {
        return Pull::PlanFailed;
    };
    Pull::Install {
        base: base.cast(),
        known: known.cast(),
        local: local.cast(),
        result: step.project(),
    }
}

fn apply(result: check::Apply) -> t::Apply {
    match result {
        check::Apply::Accept { same: true } => t::Apply::AcceptSame,
        check::Apply::Accept { same: false } => t::Apply::AcceptDifferent,
        check::Apply::Move => t::Apply::Move,
        check::Apply::FinishPublished => t::Apply::FinishPublished,
        check::Apply::Defer => t::Apply::Defer,
    }
}

// The portable format stores the decision fields inline. Keep the list
// of inputs identical in both directions and recompute only the output.
macro_rules! decisions {
    ($($name:ident: $variant:ident($input:ident { $($field:ident),+ }, $($arg:ident: $ty:ty),+)
        -> $output:ty, $project:path, $decide:path;)+) => {
        $(
            pub(in crate::transfer::v3) fn $name(
                input: check::$input, $($arg: $ty,)+ result: $output,
            ) -> Pull {
                let check::$input { $($field),+ } = input;
                Pull::$variant { $($field,)+ $($arg,)+ result: $project(result) }
            }
        )+
        fn replay_install(event: Pull) -> Option<Pull> {
            match event {
                $(Pull::$variant { $($field,)+ $($arg,)+ result: _ } => {
                    let input = check::$input { $($field),+ };
                    Some($name(input, $($arg,)+ $decide(input, $($arg),+)))
                })+
                _ => None,
            }
        }
    };
}

fn next(plan: check::Download, input: t::Check) -> check::Next {
    match input {
        t::Check::Inspect { exists, can_verify } => plan.inspect(exists, can_verify),
        t::Check::Observed(live) => plan.observed(live.cast()),
        t::Check::Checked { fits } => plan.checked(fits),
    }
}

decisions! {
    download: Download(Download { replay, installed_source, supported, read_only }, check: t::Check)
        -> check::Next, Project::project, next;
    displaced: Displacement(Displaced { versioned, authorized, deleted, moved, claimed, staged }, ack: bool)
        -> check::Occupied, Cast::cast, check::Displaced::resolve;
    replacement: Replacement(Replacement { replay, recorded, replacing, source_exists }, ack: Option<bool>, published: bool)
        -> check::Apply, apply, check::Replacement::apply;
}

pub(crate) fn replay(event: Pull) -> Option<Result<Pull, &'static str>> {
    Some(Ok(match event {
        Pull::Exchange { .. } | Pull::ExchangeUnavailable => return Some(exchange::replay(event)),
        Pull::Change {
            snapshot, compare, ..
        } => return Some(change::replay(snapshot, compare)),
        Pull::Draft { same, distinct, .. } => Pull::Draft {
            same,
            distinct,
            result: (&Plan::<()>::draft(same)).project(),
        },
        Pull::Install {
            base, known, local, ..
        } => {
            let base: admission::Base = base.cast();
            let known = known.cast();
            let local = local.cast();
            installation(Ok(base), known, local, base.plan(known, local))
        }
        _ => replay_install(event).or_else(|| recovery::replay(event))?,
    }))
}
