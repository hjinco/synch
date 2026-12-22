use super::{Files, NOTE, ORIGINAL, Result, Scenario, World};

use sync_simulation_host::harness::Fault;

pub(super) fn publish_base(world: &mut World, s: &Scenario) -> Result<String> {
    // The server skips history on creation. The first update captures the
    // common revision needed to merge the later offline edits.
    world.write(0, NOTE, b"draft\n".to_vec())?;
    world.push(0)?;
    world.pull_all()?;
    let ids = world.verify_store(0)?;
    let id = ids.get(NOTE).ok_or("initial note missing")?.clone();
    let fault = s.fault;
    world.write(0, NOTE, ORIGINAL.to_vec())?;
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
    let initial = Files::from([(NOTE.to_owned(), ORIGINAL.to_vec())]);
    for i in 0..s.peers {
        if world.files(i) != initial || world.verify_store(i)? != ids {
            return Err(format!("base note not recovered on peer {i}").into());
        }
    }
    Ok(id)
}
