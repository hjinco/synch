//! Capture only decisions and comparisons already made by the local pipeline.
//! Read sources, queue transitions and their durable results remain distinct.
use super::events::{self, Events};
use crate::execution::projection::{Cast, mirror};
use sync_content::Operation;
use sync_core::{
    planner::{Planner, push::Read},
    scan::{self, Observed},
};
use sync_trace::{
    Scope,
    evidence::{self as t, Local, Subject, Write},
};
use sync_vault_store::{Op, StateRow};

mirror! {
    events::Decision => t::Decision {
        Queued, QueuedAndRescan, Pending, Rescan, AlreadyRecorded, DraftRemoved,
        UntrackedDelete, Suppressed, Deferred, Excluded, NotApplicable
    }
    scan::Source => t::Source { Unowned, Owned, Deleting, Moving }
    scan::Absence => t::Absence { Keep, Delete, CancelCreate, ClearPending }
}

pub(super) fn baseline(trace: &Scope, path: &str, state: Option<&StateRow>) {
    if !trace.enabled() {
        return;
    }
    let pending = state.and_then(|s| s.dirty.as_ref());
    let subject = Subject {
        file: state.map(|s| s.entry_id.as_str()),
        // A rename reads the source owner first. Never claim the
        // destination until the conditional write has succeeded.
        path: match state {
            Some(row) => row
                .local
                .as_ref()
                .and_then(|r| r.path.as_deref())
                .or_else(|| row.remote.as_ref()?.path.as_deref()),
            None => Some(path),
        },
        edit: pending.map(|p| p.mutation_id.as_str()),
        ..Default::default()
    };
    trace.local(
        subject,
        Local::Baseline {
            view: t::View::Watcher,
            local: state.is_some_and(|s| s.local.is_some()),
            remote: state.is_some_and(|s| s.remote.is_some()),
            dirty: pending.is_some(),
            blocked: Some(pending.is_some_and(|p| p.blocked.is_some())),
        },
    );
}

fn prepare(trace: &Scope, op: &Op, scan: bool) -> Option<u64> {
    let batch = trace.local(Subject::default(), Local::Batch { scan })?;
    let write = |subject: Subject<'_>, change| {
        trace.local(subject.because(Some(batch)), Local::Write { scan, change });
    };
    match op {
        Op::Reconcile(rows) => {
            for row in rows {
                let dirty = row.dirty.as_ref().and_then(Option::as_ref);
                let change = if row.delete_entry {
                    Write::Remove
                } else if let Some(edit) = dirty {
                    match edit.op {
                        Operation::Upsert => Write::QueueUpsert,
                        Operation::Delete => Write::QueueDelete,
                    }
                } else if row.clear_dirty || row.dirty.is_some() {
                    Write::Clear
                } else {
                    Write::Refresh
                };
                write(
                    Subject {
                        path: row.local.as_ref().and_then(|r| r.path.as_deref()),
                        edit: dirty.map(|m| m.mutation_id.as_str()),
                        ..Subject::file(&row.entry_id)
                    },
                    change,
                );
            }
        }
        Op::Delete(file) => write(Subject::file(file), Write::Remove),
        Op::ClearLocal(file) => write(Subject::file(file), Write::Clear),
        Op::ApplyLocal(row) => write(
            Subject {
                path: row.path.as_deref(),
                ..Subject::file(&row.entry_id)
            },
            Write::Refresh,
        ),
        Op::FollowV2 {
            entry, mutation, ..
        } => write(
            Subject::file(entry).with_edit(mutation),
            Write::FollowLegacy,
        ),
        _ => write(Subject::default(), Write::Other),
    }
    Some(batch)
}

pub(super) async fn commit<E: Events>(
    io: &E,
    trace: &Scope,
    op: Op,
    scan: bool,
) -> Result<(), E::Error> {
    let batch = prepare(trace, &op, scan);
    let result = io.commit(op).await;
    if batch.is_some() {
        trace.local(
            Subject::default().because(batch),
            if result.is_ok() {
                Local::Committed
            } else {
                Local::CommitFailed
            },
        );
    }
    result
}

fn project_read(read: Read) -> t::Read {
    match read {
        Read::Cached => t::Read::Cached,
        Read::Hash => t::Read::Hash,
        Read::Defer {
            possible_move: false,
        } => t::Read::Defer,
        Read::Defer {
            possible_move: true,
        } => t::Read::DeferPossibleMove,
    }
}

pub(super) fn read(
    trace: &Scope,
    subject: Subject<'_>,
    source: scan::Source,
    cached: impl FnOnce() -> bool,
    can_hash: impl FnOnce() -> bool,
) -> Read {
    if !trace.enabled() {
        return Planner::read_source(source, cached, can_hash);
    }
    let mut cache = None;
    let mut capacity = None;
    let result = Planner::read_source(
        source,
        || *cache.insert(cached()),
        || *capacity.insert(can_hash()),
    );
    trace.local(
        subject,
        Local::ReadSource {
            source: source.cast(),
            cache,
            capacity,
            result: project_read(result),
        },
    );
    result
}

pub(super) fn change<I>(observed: Observed<I>, candidate: bool, change: &scan::Change<I>) -> Local {
    let result = match change {
        scan::Change::Ignore => t::Match::Ignore,
        scan::Change::Refresh => t::Match::Refresh,
        scan::Change::Upsert(Some(_)) => t::Match::Reserved,
        scan::Change::Upsert(None) => t::Match::Upsert,
        scan::Change::CheckDispatch { missing: true } => t::Match::CheckMissing,
        scan::Change::CheckDispatch { missing: false } => t::Match::CheckDispatch,
    };
    Local::Match {
        deferred: observed.deferred,
        unchanged: observed.unchanged,
        different_spelling: observed.different_spelling,
        reserved: observed.reserved.is_some(),
        owned: observed.owned,
        candidate,
        result,
    }
}

/// Only replay the four decisions with complete inputs. Path-sensitive
/// watcher dispositions and wakeups remain observations.
pub(crate) fn replay(mut input: Local) -> Option<Result<Local, &'static str>> {
    match input {
        Local::ReadSource {
            source,
            ref mut cache,
            ref mut capacity,
            ref mut result,
        } => {
            let cached = cache.take();
            let available = capacity.take();
            *result = project_read(Planner::read_source(
                source.cast(),
                || *cache.insert(cached.unwrap_or_default()),
                || *capacity.insert(available.unwrap_or_default()),
            ));
            if (cached.is_none() && cache.is_some()) || (available.is_none() && capacity.is_some())
            {
                return Some(Err("Missing cache or capacity observation"));
            }
        }
        Local::Compare {
            same_content,
            same_stat,
            same_target,
            pending_matches,
            ref mut result,
        } => {
            *result = events::compare(same_content, same_stat, same_target, pending_matches);
        }
        Local::Match {
            deferred,
            unchanged,
            different_spelling,
            reserved,
            owned,
            candidate,
            ..
        } => {
            let observed = Observed {
                deferred,
                unchanged,
                different_spelling,
                reserved: reserved.then_some(()),
                owned,
            };
            input = change(observed, candidate, &observed.decide(|| candidate));
        }
        Local::Missing {
            reused,
            possible_rename,
            moved,
            published,
            draft,
            ref mut result,
        } => {
            *result =
                scan::Absence::decide(reused, possible_rename, moved, published, draft).cast();
        }
        _ => return None,
    }
    Some(Ok(input))
}
