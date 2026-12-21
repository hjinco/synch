mod conflict;
mod generate;
mod invariants;
mod offline;
mod recovery;
mod timeline;
pub use generate::{Action, Race, Random, Scenario};
use std::collections::BTreeMap;
use sync_simulation_host::harness::World;

type Files = BTreeMap<String, Vec<u8>>;
type Result<T> = std::result::Result<T, String>;
const NOTE: &str = "note.md";
const MOVED: &str = "archive/moved.md";
const ORIGINAL: &[u8] = b"title\n\nbody\n";
const LOCAL: &[u8] = "title\n\n본문\n".as_bytes();
const REMOTE: &[u8] = b"updated\n\nbody\n";

#[derive(Debug, PartialEq)]
pub struct Outcome {
    pub timeline: Option<Files>,
    pub files: Files,
    pub ids: BTreeMap<String, String>,
    pub writes: (u64, usize, usize),
}

pub fn execute(
    s: &Scenario,
    activity: &mut Option<sync_simulation_host::harness::Activity>,
    choose: impl FnMut(&[u64]) -> u64 + 'static,
) -> Result<Outcome> {
    let selector = std::rc::Rc::new(std::cell::RefCell::new(choose));
    let create = || {
        let shared = selector.clone();
        World::new(s.peers, move |ready| shared.borrow_mut()(ready))
    };
    let mut world = create()?;
    let original_id = recovery::publish_base(&mut world, s)?;
    let mut expected = Files::new();
    offline::background(s, &mut world, &mut expected)?;
    conflict::race(s, &world, &mut expected)?;
    let mut outcome = invariants::verify(&mut world, s.race, &original_id, expected)?;
    drop(world);
    if let Some(events) = &s.timeline {
        outcome.timeline = Some(
            timeline::execute(
                create()?,
                s.peers,
                events,
                activity.get_or_insert_default(),
                s.race_edits,
            )
            .map_err(|e| format!("timeline: {e}"))?,
        );
    }
    Ok(outcome)
}
