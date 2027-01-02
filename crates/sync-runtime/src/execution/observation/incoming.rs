//! Convert a single installed source and an authenticated successor. The
//! original row stays available for authorization under the path locks.
use sync_core::installation::{Base, Conflict, Install, Known, Occupant};
use sync_vault_store::{RemoteRow, StateRow};

// The remote descriptor includes more information than File. A timestamp
// is not part of that identity because a push has no server timestamp.
pub(crate) fn installation(
    old: Option<&StateRow>,
    row: &RemoteRow,
    envelope: &str,
    observe: impl FnOnce(Result<Base, Conflict>, Known, Occupant, Result<Install, Conflict>),
) -> Result<Install, &'static str> {
    let mut base = 0;
    let mut known = Known::New;
    let mut local = Occupant::Clean;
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
            } else if previous.revision < row.revision {
                Known::Older
            } else {
                Known::SameOrNewer
            };
        }
        let matches_target = state.local.as_ref().is_some_and(|l| {
            !l.deleted && l.path == row.path && l.v3 == row.v3 && l.hash == row.hash
        });
        local = match &state.dirty {
            None if matches_target => Occupant::MatchesTarget,
            None => Occupant::Clean,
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
    let base = Base::compare(base, row.revision);
    let result = base.and_then(|b| b.plan(known, local));
    observe(base, known, local, result);
    result.map_err(|error| match error {
        Conflict::Revision => "Conflicting local block revision",
        Conflict::Edit => "Conflicting pending edit",
    })
}
