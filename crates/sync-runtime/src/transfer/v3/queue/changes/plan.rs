//! Project the exact store rows into core facts. Keep the rows, authenticated
//! descriptors, path spellings and merge implementation on the host.
use super::{Incoming, dispatch, pricing, revision};
use crate::execution::observation;
use sync_core::{
    incoming::{self, Edit, Head, Journal, Snapshot, Source},
    planner::{Planner, pull::Comparison},
};
use sync_merge::MergeStrategy;
use sync_vault_store::{RemoteRow, StateRow};

pub(super) type Plan = incoming::Plan<MergeStrategy>;

fn journal(state: &StateRow, row: &RemoteRow) -> Journal {
    let Some(previous) = &state.remote else {
        return Journal::Missing;
    };
    let base = &state.base;
    if previous == row {
        Journal::Replay
    } else if previous.revision != base.revision
        || previous.v3 != base.v3
        || previous.blob_id != base.blob_id
        || previous.hash != base.hash
        || previous.deleted != base.deleted
    {
        Journal::Other
    } else if previous.path == base.path {
        Journal::Base
    } else if previous.path.is_none() {
        Journal::ReleasedBase
    } else {
        Journal::Other
    }
}

pub(super) fn conflict_path(
    plan: &Plan,
    state: &StateRow,
    row: &RemoteRow,
) -> Result<Option<String>, &'static str> {
    matches!(plan, Plan::Conflict { .. })
        .then(|| state.conflict_path_for(row).ok_or("Missing conflict path"))
        .transpose()
}

pub(super) fn plan_change(
    state: &StateRow,
    row: &RemoteRow,
    path: &str,
    incoming: &Incoming<'_>,
    config_delete: bool,
    trace: Option<&sync_trace::Scope>,
) -> Result<Plan, &'static str> {
    let base = &state.base;
    if revision::same_revision(base, row)? {
        return Ok(Plan::Finish(incoming::Finish::Done));
    }
    let base_path = base.path.as_deref().unwrap_or(path);
    let journal = journal(state, row);
    let head = if !row.deleted {
        if row.v3.is_some() {
            Head::Versioned
        } else {
            Head::Whole
        }
    } else {
        match incoming {
            Incoming::LegacyDeletion { marked: true } => Head::MarkedLegacy,
            Incoming::LegacyDeletion { marked: false } => Head::Legacy,
            Incoming::Deletion => Head::Deletion,
            _ => Head::RecordedDeletion,
        }
    };
    let source = state.local.as_ref().map(|local| Source {
        deleted: local.deleted,
        has_digest: local.hash.is_some(),
        same_content_as_base: local.hash == base.hash && local.v3 == base.v3,
        same_path_as_base: local.path == base.path,
        legacy_identity_matches: base.v3.is_none()
            && local.legacy_identity().is_some()
            && local.blob_id == base.blob_id,
    });
    let edit = state.dirty.as_ref().map(|p| Edit {
        matches_source: p.blocked.is_none()
            && state
                .local
                .as_ref()
                .is_some_and(|local| p.matches_v3_edit(local, base)),
        possible_echo: dispatch::possible_echo(p, row),
        queued: p.queued_block(),
        displacing: p.displacing(),
    });
    let snapshot = Snapshot {
        has_base: base.revision > 0,
        base_deleted: base.deleted,
        base_named: base.path.is_some(),
        legacy_base: base.v3.is_none(),
        journal,
        source,
        edit,
        head,
        direct_successor: base.revision.checked_add(1) == Some(row.revision),
        renamed: base_path != path,
        rotated_payload: journal == Journal::Replay
            && row.path.as_deref() == Some(path)
            && super::ownership::rotated_payload(state),
        config_delete,
        editable: config_delete && state.editable_v3(crate::VAULT_KEY_VERSION),
    };
    let mut comparison = None;
    let result = Planner::change(snapshot, || {
        let local = state.local.as_ref().ok_or("Missing local observation")?;
        let strategy = match incoming {
            Incoming::File(remote, _) => {
                let source = local.live_path().unwrap_or(base_path);
                let destination = if path == base_path { source } else { path };
                // A rename cannot change the merge algorithm or turn a
                // dispatched edit into an unsent one.
                crate::conflict::merge_for_text_writer(destination).filter(|strategy| {
                    [base_path, source]
                        .iter()
                        .all(|p| sync_rules::merge_strategy(p) == Some(*strategy))
                        && state.dirty.as_ref().is_some_and(|p| {
                            dispatch::can_merge(p, remote.revision, remote.content_ref)
                        })
                })
            }
            _ => None,
        };
        let input = Comparison {
            view: observation::view(state, Some(row))?,
            same_digest: local.hash == row.hash,
            previous_length: pricing::previous_length(local),
            incoming_length: row.v3.as_ref().and_then(|v| v.length),
            merge: strategy,
        };
        if trace.is_some_and(sync_trace::Scope::enabled) {
            comparison = Some(crate::transfer::v3::evidence::pull::comparison(&input));
        }
        Ok(input)
    });
    if let Some(trace) = trace
        && trace.enabled()
    {
        use crate::transfer::v3::evidence::{pull, state_subject};
        trace.note(state_subject(state), || {
            sync_trace::evidence::Detail::Pull(pull::change(
                snapshot,
                comparison,
                result.as_ref().ok(),
            ))
        });
    }
    result
}
