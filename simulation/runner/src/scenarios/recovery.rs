use super::{NOTE, ORIGINAL, Result, Scenario, World};

use sync_simulation_host::harness::Fault;

pub(super) fn publish_base(world: &mut World, s: &Scenario) -> Result<String> {
    // The server skips history on creation. The first update captures the
    // common revision needed to merge the later offline edits.
    let ids = world.seed(&[(NOTE, b"draft\n")])?;
    let id = ids.get(NOTE).ok_or("initial note missing")?.clone();
    let fault = s.fault;
    world.write(0, NOTE, ORIGINAL)?;
    if fault == Fault::AfterCommit {
        world.interrupt(0, fault)?;
        world.pull(0)?;
        world.push(0)?;
    } else {
        world.push(0)?;
        world.interrupt(1, fault)?;
    }
    world.pull_all()?;
    if world.cursor() != 2 {
        return Err("unexpected number of commits after recovery".into());
    }
    if world.expect_files(&[(NOTE, ORIGINAL)])? != ids {
        return Err("base note identity changed during recovery".into());
    }
    Ok(id)
}
