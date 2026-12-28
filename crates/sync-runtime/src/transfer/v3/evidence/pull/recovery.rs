use super::{Cast, Pull, mirror, t};
use crate::execution::projection::fields;
use sync_core::{
    incoming::{
        Finish,
        admission::{self as a, Input},
    },
    planner::{pull::merge as m, recovery as r},
};

mirror! {
    a::Pending => t::Pending { Clean, Partial, Complete }
    m::Evidence => t::MergeInput { SourceChanged, Overlap, Capacity, Merged { same_as_remote, writable } }
}
fields! { Input => t::Record { base, remote_known, local_known, pending, restore } }

pub(in crate::transfer::v3) fn admission(
    record: Option<Input>,
    deleted: bool,
    read_only: bool,
    result: a::Admission,
) -> Pull {
    Pull::Admit {
        record: record.cast(),
        deleted,
        read_only,
        result: match result {
            a::Admission::Inspect => t::Admission::Inspect,
            a::Admission::PendingOnReplica => t::Admission::PendingOnReplica,
            a::Admission::Finish(Finish::Done) => t::Admission::Done,
            a::Admission::Finish(Finish::Defer) => t::Admission::Defer,
            a::Admission::Finish(Finish::Install) => t::Admission::Install,
        },
    }
}

pub(in crate::transfer::v3) fn recovery_input<R, M>(
    recovery: &r::Recovery,
    s: &r::Snapshot<R, M>,
) -> t::Recovery {
    t::Recovery {
        checked_merge: recovery.checked_merge,
        checked_replacement: recovery.checked_replacement,
        below_head: s.below_head,
        pending_install: s.install.is_some(),
        merge: s.merge.is_some(),
        editable_delete: s.editable_delete,
        blocked: s.blocked,
    }
}

pub(in crate::transfer::v3) fn merge(
    replay: bool,
    event: m::Evidence,
    decision: m::Result,
) -> Pull {
    use t::MergeDecision as D;
    let result = match decision {
        m::Result::Recheck => D::Recheck,
        m::Result::Defer => D::Defer,
        m::Result::Preserve => D::Preserve,
        m::Result::Write { queue_edit: true } => D::QueueEdit,
        m::Result::Write { queue_edit: false } => D::Accept,
    };
    Pull::Merge {
        replay,
        input: event.cast(),
        result,
    }
}

pub(super) fn replay(event: Pull) -> Option<Pull> {
    Some(match event {
        Pull::Admit {
            record,
            deleted,
            read_only,
            ..
        } => {
            let observed = record.cast();
            admission(
                observed,
                deleted,
                read_only,
                a::admit(observed, deleted, read_only),
            )
        }
        Pull::Recover { input, .. } => {
            let mut recovery = r::Recovery {
                checked_merge: input.checked_merge,
                checked_replacement: input.checked_replacement,
            };
            let command = recovery.next(r::Snapshot {
                below_head: input.below_head,
                install: input.pending_install.then_some(()),
                merge: input.merge.then_some(()),
                editable_delete: input.editable_delete,
                blocked: input.blocked,
            });
            Pull::Recover {
                input,
                result: crate::driver::trace::recovery(&command),
            }
        }
        Pull::Merge { replay, input, .. } => {
            let event = input.cast();
            merge(replay, event, m::Merge { replay }.observed(event))
        }
        _ => return None,
    })
}
