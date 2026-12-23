//! Decide what happens to the entry before reserving content or locking paths.
//! A name and the bytes stored under it can change independently.
use super::{Action, Incoming, clean_tombstone, dispatch, pricing, revision};
use sync_vault_store::{RemoteRow, StateRow};

pub(super) enum Plan {
    Finish(Action),
    AdvanceDeletion,
    Acknowledge {
        same: bool,
    },
    Move,
    /// Rebase the verified local edit, following a remote rename if needed.
    CarryEdit,
    /// The incoming bytes are already at the locally chosen name.
    KeepName,
    /// Stage changed bytes before vacating a name on either replica.
    ReplaceMoved,
    Conflict(String),
}

// Resolve identities before acquiring path locks. The exact snapshot is
// checked again under those locks before any filesystem changes.
pub(super) fn plan_change(
    state: &StateRow,
    row: &RemoteRow,
    path: &str,
    incoming: &Incoming<'_>,
    config_delete: bool,
) -> Result<Plan, &'static str> {
    let base = &state.base;
    if revision::same_revision(base, row)? {
        return Ok(Plan::Finish(Action::Done));
    }
    let base_path = base.path.as_deref().unwrap_or(path);
    let replay = state.remote.as_ref() == Some(row);
    // A journaled vacancy can follow a move. The install path rechecks
    // ownership and never overwrites an occupied destination.
    if replay && !row.deleted && row.v3.is_some() && state.local.is_none() && state.dirty.is_none()
    {
        return Ok(Plan::Finish(Action::Install));
    }
    if replay && row.path.as_deref() == Some(path) && super::ownership::rotated_payload(state) {
        return Ok(Plan::Finish(Action::Install));
    }
    // A first-pull conflict has a verified local create but no common base.
    // Only replay the exact journaled head and its original source.
    if replay
        && base.revision == 0
        && !row.deleted
        && row.v3.is_some()
        && let (Some(local), Some(p)) = (&state.local, &state.dirty)
        && local.live_path() == Some(path)
        && p.queued_block()
        && p.blocked.is_none()
        && p.matches_v3_edit(local, base)
        && !p.displacing()
        && p.upload_attempt().is_none()
    {
        return Ok(Plan::Conflict(
            state
                .conflict_path_for(row)
                .ok_or("Missing conflict path")?,
        ));
    }
    // V2 released the remote path when recording an excluded move.
    // Only a marked legacy deletion can use the still-installed source.
    // The clean v2 identity and source bytes must still match below.
    let released = matches!(incoming, Incoming::LegacyDeletion { marked: true })
        && base.v3.is_none()
        && state.dirty.is_none();
    if !replay
        && state.remote.as_ref().is_some_and(|r| {
            r.revision != base.revision
                || r.path != base.path && !(released && r.path.is_none())
                || r.v3 != base.v3
                || r.blob_id != base.blob_id
                || r.hash != base.hash
                || r.deleted != base.deleted
        })
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    // A restore may be followed by a rename or another deletion between
    // pulls. No previous file remains to move from the deleted name.
    if clean_tombstone(state) {
        return Ok(if row.deleted {
            Plan::AdvanceDeletion
        } else {
            Plan::Finish(Action::Install)
        });
    }
    if !row.deleted
        && base_path == path
        && state
            .dirty
            .as_ref()
            .is_none_or(|p| dispatch::possible_echo(p, row))
    {
        return Ok(Plan::Finish(Action::Install));
    }
    if base.deleted
        || state.remote.is_none()
        // v2 can seal the new name after an unsent local rename. v3
        // always seals the installed name for a direct successor.
        || matches!(incoming, Incoming::Deletion) && base_path != path && row.revision == base.revision + 1
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    let Some(local) = &state.local else {
        return Ok(Plan::Finish(Action::Defer));
    };
    // A pre-upgrade base has no v3 descriptor. Only a clean, fully
    // identified v2 installation can authorize a move or deletion.
    if base.v3.is_none()
        && (base.revision == 0
            || base.path.is_none()
            || state.dirty.is_some()
            || local.legacy_identity().is_none()
            || local.blob_id != base.blob_id)
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    let same = local.path == row.path && local.hash == row.hash && !row.deleted;
    let conflict = state.dirty.is_some() && !local.deleted && !same;
    if let Some(p) = &state.dirty {
        if p.blocked.is_some() || !p.matches_v3_edit(local, base) {
            return Ok(Plan::Finish(Action::Defer));
        }
    } else if config_delete && local.deleted && state.editable_v3(crate::VAULT_KEY_VERSION) {
        // An unsent deletion was canceled while this category was disabled.
        // Verify the path is still absent before accepting the remote deletion.
        return Ok(Plan::Acknowledge { same: false });
    } else if local.deleted
        || local.path != base.path
        || local.hash != base.hash
        || local.v3 != base.v3
    {
        return Ok(Plan::Finish(Action::Defer));
    }
    if local.deleted || same {
        return Ok(Plan::Acknowledge { same });
    }
    let local_moved = local.path != base.path;
    if !row.deleted && (base_path != path || local_moved) {
        let local_edited = local.hash != base.hash;
        let remote_edited = row.hash != base.hash || row.v3 != base.v3;
        if local.hash.is_some() && local.hash == row.hash {
            if pricing::previous_length(local)
                .is_some_and(|size| Some(size) != row.v3.as_ref().and_then(|v| v.length))
            {
                return Err("Inconsistent move length");
            }
            return Ok(if base_path == path {
                Plan::KeepName
            } else {
                Plan::Move
            });
        }
        if !remote_edited && local_edited {
            return Ok(Plan::CarryEdit);
        }
        if !local_edited {
            return Ok(Plan::ReplaceMoved);
        }
    }
    // Settings prefer the remote revision. Keep the verified edit in
    // trash instead of publishing a conflict file under a plugin directory.
    if conflict && !config_delete {
        return Ok(Plan::Conflict(
            state
                .conflict_path_for(row)
                .ok_or("Missing conflict path")?,
        ));
    }
    Ok(Plan::Move)
}

impl Plan {
    /// If only this device renamed the file, install at its chosen name
    /// and queue a rename of the authenticated revision.
    pub(super) fn keeps_local_name(&self, base: &str, source: &str, target: &str) -> bool {
        matches!(self, Self::KeepName | Self::ReplaceMoved | Self::CarryEdit)
            && base == target
            && source != base
    }

    pub(super) fn replaces_content(&self, deleted: bool) -> bool {
        !deleted
            && matches!(
                self,
                Self::Conflict(_) | Self::ReplaceMoved | Self::Acknowledge { same: false }
            )
    }
}
