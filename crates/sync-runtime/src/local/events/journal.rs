//! Store only explicit watcher observations. A scan can infer a candidate
//! from its digest, but cannot establish that a user moved that file.
use super::{Coordinator, Events, Op, SyncProtocol, read};
use sync_vault_store::{MoveEdit, ObservedMove};

pub(crate) async fn load<E: Events>(io: &E, coordinator: &Coordinator) -> Result<(), E::Error> {
    if coordinator.move_vault().is_some() || io.local_protocol() != Some(SyncProtocol::V3) {
        return Ok(());
    }
    let Some(vault) = io.upload_vault().await? else {
        return Ok(());
    };
    let observations = io.query(read::ObservedMoves(vault)).await?;
    // A previous scan may have finished writing the files just before
    // shutdown. Pruning rechecks those entries in the write.
    if !observations.stale.is_empty() {
        io.commit(Op::ObservedMoves {
            vault,
            edit: MoveEdit::Prune(observations.stale),
        })
        .await?;
    }
    coordinator.restore_moves(vault, observations.active);
    Ok(())
}

// The caller holds the event paths. The store also checks the owner
// because a receipt or an unrelated watcher may have won first.
pub(super) async fn save<E: Events>(
    io: &E,
    coordinator: &Coordinator,
    before: Option<ObservedMove>,
    mut after: Option<ObservedMove>,
    deleted: bool,
) -> Result<(), E::Error> {
    let Some(vault) = coordinator.move_vault() else {
        return Ok(());
    };
    let Some(id) = after.as_ref().or(before.as_ref()).map(|m| m.entry.clone()) else {
        return Ok(());
    };
    if deleted && let Some(mut gone) = before {
        gone.target = None;
        after = Some(gone);
    }
    let prior = coordinator.saved_move(&id);
    if prior != after {
        io.commit(Op::ObservedMoves {
            vault,
            edit: MoveEdit::observe(prior, after.clone()),
        })
        .await?;
        coordinator.set_saved_move(id, after);
    }
    Ok(())
}
