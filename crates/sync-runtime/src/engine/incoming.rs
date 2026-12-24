//! Convert a single installed source and an authenticated successor. The
//! original row stays available for authorization under the path locks.
use super::{file, parse_digest, path_id, remote_head};
use sync_content::ContentRef;
use sync_core::{
    Digest, Head, Observation, Policy, Resolution,
    installation::{self, Conflict, Install, Known, Occupant},
};
use sync_vault_store::{RemoteRow, StateRow};

pub(crate) fn receive(
    state: &StateRow,
    row: &RemoteRow,
    policy: Policy,
) -> Result<Resolution, &'static str> {
    let base = &state.base;
    let local = state.local.as_ref().ok_or("Missing local observation")?;
    if state.entry_id != row.entry_id
        || local.entry_id != row.entry_id
        || base.entry_id != row.entry_id
    {
        return Err("Mismatched entry observation");
    }
    let original_path = base.path.as_deref().ok_or("Missing base path")?;
    let whole = |v: Option<&sync_vault_store::RevisionInfo>| {
        matches!(v.and_then(|v| v.content_ref), Some(ContentRef::WholeV2(_)))
    };
    if base.hash.is_none() && !whole(base.v3.as_deref()) {
        return Err("Missing base digest");
    }
    let source = if local.deleted {
        None
    } else {
        Some(file(
            local.live_path().ok_or("Missing local path")?,
            local.hash.as_deref().ok_or("Missing local digest")?,
        )?)
    };
    // A whole-file root can predate metadata digests. Never invent a
    // digest or infer equality from two missing hashes. Stage and verify
    // the authenticated body before replacing or preserving any source.
    if !row.deleted && row.hash.is_none() {
        if !whole(row.v3.as_deref()) {
            return Err("Missing revision digest");
        }
        let original = base
            .hash
            .as_deref()
            .map(parse_digest)
            .transpose()?
            .map(Digest);
        return Ok(sync_core::without_remote_digest(original, source, policy));
    }
    let remote = remote_head(row)?;
    let Some(hash) = &base.hash else {
        return Ok(sync_core::without_base_digest(
            path_id(original_path),
            source,
            remote.content,
        ));
    };
    let original = file(original_path, hash)?;
    Observation {
        base: Head {
            revision: base.revision,
            content: Some(original),
        },
        local: source,
        remote,
        policy,
        same_root: base.v3.is_some() && base.v3 == row.v3,
    }
    .resolve()
    .map_err(|_| "Invalid incoming observation")
}

// The remote descriptor includes more information than File. A timestamp
// is not part of that identity because a push has no server timestamp.
pub(crate) fn installation(
    old: Option<&StateRow>,
    row: &RemoteRow,
    envelope: &str,
) -> Result<Install, &'static str> {
    let mut base = 0;
    let mut known = Known::New;
    let mut local = Occupant::Clean {
        matches_target: false,
    };
    if let Some(state) = old {
        if state.entry_id != row.entry_id {
            return Err("Mismatched installation entry");
        }
        base = state.base.revision;
        if let Some(previous) = &state.remote {
            known = if previous.entry_id == row.entry_id
                && previous.revision == row.revision
                && previous.path == row.path
                && previous.v3 == row.v3
                && previous.blob_id == row.blob_id
                && previous.hash == row.hash
                && previous.deleted == row.deleted
            {
                Known::Target
            } else {
                Known::Other(previous.revision)
            };
        }
        let matches_target = state.local.as_ref().is_some_and(|l| {
            !l.deleted && l.path == row.path && l.v3 == row.v3 && l.hash == row.hash
        });
        local = match &state.dirty {
            None => Occupant::Clean { matches_target },
            Some(p)
                if state.base.v3 == row.v3
                    && state.base.hash == row.hash
                    && p.base_revision == row.revision
                    && p.base_v3 == row.v3
                    && p.base_hash == row.hash =>
            {
                Occupant::EditOfTarget
            }
            Some(p)
                if matches_target
                    && p.blocked.is_none()
                    && super::matches_echo(p, row, envelope) =>
            {
                Occupant::ExactEcho
            }
            Some(_) => Occupant::OtherEdit,
        };
    }
    installation::plan(base, known, row.revision, local).map_err(|error| match error {
        Conflict::Revision => "Conflicting local block revision",
        Conflict::Edit => "Conflicting pending edit",
    })
}
