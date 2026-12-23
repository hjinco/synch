//! Deterministic sync regressions driven through the public simulation host.
mod conflicts;
mod connectivity;
mod exclusions;
mod history;
mod interrupted_moves;
mod legacy;
mod missed_events;
mod moves;
mod occupied_move;
mod path_claims;
mod path_reuse;
mod receipts;
mod recovery;
mod replacement;
mod scan_races;

use sync_simulation_harness::World;
use sync_simulation_host::Result;

// Only the generated conflict name comes from disk. Each test supplies
// the expected bytes and every other path independently.
fn conflict_path(world: &World) -> Result<String> {
    world
        .files(0)
        .into_keys()
        .find(|path| path.contains("(conflict "))
        .ok_or_else(|| "missing conflict copy".into())
}
