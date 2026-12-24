mod conflict;
mod generate;
mod invariants;
mod offline;
mod recovery;
mod rounds;
mod scans;
mod timeline;
pub use generate::{Action, Race, Random, Scenario};
use std::collections::BTreeMap;
use sync_simulation_harness::World;
use sync_simulation_host::Result;

type Files = BTreeMap<String, Vec<u8>>;
const NOTE: &str = "note.md";
const MOVED: &str = "archive/moved.md";
const ORIGINAL: &[u8] = b"title\n\nbody\n";
const LOCAL: &[u8] = "title\n\n본문\n".as_bytes();
const REMOTE: &[u8] = b"updated\n\nbody\n";

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Phase {
    Conflict,
    Timeline,
    Offline(rounds::Workload, u8),
    ScanSetup,
    Scan(scans::Trial),
}

#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub timeline: Option<Files>,
    pub offline: Option<Files>,
    pub files: Files,
    pub ids: BTreeMap<String, String>,
    pub writes: (u64, usize, usize),
}

fn verify_moves(expected: &BTreeMap<String, String>, ids: &BTreeMap<String, String>) -> Result<()> {
    for (path, original) in expected {
        if ids.get(path) != Some(original) {
            return Err(format!("moved file lost its history: {path}").into());
        }
    }
    Ok(())
}

pub fn execute(
    s: &Scenario,
    activity: &mut Option<sync_simulation_harness::Activity>,
    phase: &mut Phase,
    recording: &sync_simulation_host::replay::events::Recording,
    choose: impl FnMut(&[u64]) -> u64 + 'static,
) -> Result<Outcome> {
    let selector = std::rc::Rc::new(std::cell::RefCell::new(choose));
    let create = |peers| {
        let shared = selector.clone();
        let choose = move |ready: &[u64]| shared.borrow_mut()(ready);
        World::controlled(peers, choose, s.config.clone(), Some(recording.clone()))
    };
    let mut world = create(s.peers)?;
    let original_id = recovery::publish_base(&mut world, s)?;
    let mut expected = Files::new();
    offline::background(s, &mut world, &mut expected)?;
    conflict::race(s, &mut world, &mut expected)?;
    let mut outcome = invariants::verify(&mut world, s.race, &original_id, expected)?;
    drop(world);
    if let Some(events) = &s.timeline {
        *phase = Phase::Timeline;
        outcome.timeline = Some(timeline::execute(
            create(s.peers)?,
            s.peers,
            events,
            activity.get_or_insert_default(),
            s.race_edits,
        )?);
    }
    if !s.scans.is_empty() {
        *phase = Phase::ScanSetup;
        scans::execute(
            create(s.peers)?,
            &s.scans,
            activity.get_or_insert_default(),
            phase,
        )?;
    }
    if let Some(first) = s.rounds.first() {
        *phase = Phase::Offline(first.workload, first.tag);
        outcome.offline = Some(rounds::execute(
            create(first.order.len())?,
            &s.rounds,
            phase,
        )?);
    }
    Ok(outcome)
}
