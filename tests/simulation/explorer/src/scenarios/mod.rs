mod conflict;
mod generate;
mod invariants;
mod offline;
mod recovery;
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Conflict,
    Timeline,
    ScanSetup,
    Scan(scans::Trial),
}

#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub timeline: Option<Files>,
    pub files: Files,
    pub ids: BTreeMap<String, String>,
    pub writes: (u64, usize, usize),
}

pub fn execute(
    s: &Scenario,
    activity: &mut Option<sync_simulation_harness::Activity>,
    phase: &mut Phase,
    choose: impl FnMut(&[u64]) -> u64 + 'static,
) -> Result<Outcome> {
    let selector = std::rc::Rc::new(std::cell::RefCell::new(choose));
    let create = || {
        let shared = selector.clone();
        let choose = move |ready: &[u64]| shared.borrow_mut()(ready);
        match &s.config {
            Some(config) => World::with_config(s.peers, choose, config.clone()),
            None => World::new(s.peers, choose),
        }
    };
    let mut world = create()?;
    let original_id = recovery::publish_base(&mut world, s)?;
    let mut expected = Files::new();
    offline::background(s, &mut world, &mut expected)?;
    conflict::race(s, &mut world, &mut expected)?;
    let mut outcome = invariants::verify(&mut world, s.race, &original_id, expected)?;
    drop(world);
    if let Some(events) = &s.timeline {
        *phase = Phase::Timeline;
        outcome.timeline = Some(timeline::execute(
            create()?,
            s.peers,
            events,
            activity.get_or_insert_default(),
            s.race_edits,
        )?);
    }
    if !s.scans.is_empty() {
        *phase = Phase::ScanSetup;
        scans::execute(create()?, &s.scans, activity.get_or_insert_default(), phase)?;
    }
    Ok(outcome)
}
