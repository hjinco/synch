//! Each device can edit the same notes and has a private file for exact
//! rename/delete checks. Unique lines survive either a merge or a conflict.
use super::{Files, Random, Result, World};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use sync_simulation_host::harness::{Activity, Event, Fault, Step};

const SHARED: [&str; 2] = ["team.md", "ideas.md"];
const BASE: &str = "Initial note\n";

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Timed {
    peer: usize,
    delay: u8,
    action: Action,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum Action {
    Create(u8),
    Save(u8),
    Move,
    Delete,
    Append(usize, u8),
    Disconnect,
    Connect,
    Restart,
    Push,
    Pull,
    Arm(Fault, u8),
}

pub fn generate(peers: usize, rng: &mut Random, race_edits: bool) -> Vec<Timed> {
    use Action::*;
    let mut exists = vec![false; peers];
    let mut offline = vec![false; peers];
    let faults = [
        Fault::NetworkError,
        Fault::AfterCommit,
        Fault::AfterWrite,
        Fault::WriteError,
    ];
    (0..24 + rng.pick(33))
        .map(|index| {
            let peer = rng.pick(peers);
            let action = match rng.pick(if race_edits { 16 } else { 20 }) {
                0 | 1 => {
                    offline[peer] = !offline[peer];
                    if offline[peer] { Disconnect } else { Connect }
                }
                2 => Restart,
                3 | 4 => Arm(faults[rng.pick(faults.len())], rng.pick(3) as u8),
                5 | 6 => Pull,
                7 => Push,
                8 if exists[peer] => Move,
                9 if exists[peer] => {
                    exists[peer] = false;
                    Delete
                }
                16..=19 => Create(index as u8),
                10..=13 => Append(rng.pick(SHARED.len()), index as u8),
                _ => {
                    exists[peer] = true;
                    Save(index as u8)
                }
            };
            Timed {
                peer,
                delay: 1 + rng.pick(8) as u8,
                action,
            }
        })
        .collect()
}

#[derive(Default)]
struct Model {
    private: Files,
    lines: [BTreeSet<String>; SHARED.len()],
}

impl Model {
    fn plan(&mut self, peers: usize, events: &[Timed]) -> Option<Vec<Step>> {
        let mut names: Vec<_> = (0..peers).map(|i| format!("personal-{i}.md")).collect();
        events
            .iter()
            .map(|step| {
                let i = step.peer;
                let name = names.get_mut(i)?;
                if !(1..=8).contains(&step.delay) {
                    return None;
                }
                let event = match step.action {
                    Action::Append(slot, tag) => {
                        let line = format!("peer {i} edit {tag}");
                        if !self.lines.get_mut(slot)?.insert(line.clone()) {
                            return None;
                        }
                        Event::Append(SHARED[slot].into(), format!("{line}\n").into_bytes())
                    }
                    Action::Create(tag) => {
                        let path = format!("inbox/{i}-{tag}.md");
                        let bytes = format!("new {i} {tag}\n").into_bytes();
                        if self.private.insert(path.clone(), bytes.clone()).is_some() {
                            return None;
                        }
                        Event::Create(path, bytes)
                    }
                    Action::Save(tag) => {
                        let bytes = format!("peer {i} private {tag}\n").into_bytes();
                        self.private.insert(name.clone(), bytes.clone());
                        Event::Save(name.clone(), bytes)
                    }
                    Action::Move => {
                        let bytes = self.private.remove(name)?;
                        let old = name.clone();
                        *name = format!("moved/{old}");
                        self.private.insert(name.clone(), bytes);
                        Event::Rename(old, name.clone())
                    }
                    Action::Delete => {
                        self.private.remove(name)?;
                        Event::Delete(name.clone())
                    }
                    Action::Disconnect => Event::Offline(true),
                    Action::Connect => Event::Offline(false),
                    Action::Restart => Event::Restart,
                    Action::Push => Event::Push,
                    Action::Pull => Event::Pull,
                    Action::Arm(point, skip) => Event::Arm(point, skip),
                };
                Some(Step {
                    peer: i,
                    delay: step.delay,
                    event,
                })
            })
            .collect()
    }

    fn verify(&self, files: &Files) -> Result<()> {
        let mut private = files.clone();
        for (slot, path) in SHARED.iter().enumerate() {
            let prefix = format!("{} (conflict ", path.trim_end_matches(".md"));
            let mut seen = BTreeSet::new();
            let mut bodies = BTreeSet::new();
            for (name, content) in files {
                if name != path && !(name.starts_with(&prefix) && name.ends_with(").md")) {
                    continue;
                }
                private.remove(name);
                let text = std::str::from_utf8(content).map_err(|_| "invalid note text")?;
                let lines = text.strip_prefix(BASE).ok_or("missing note header")?;
                if !bodies.insert(content) || (name != path && lines.is_empty()) {
                    return Err(format!("spurious conflict copy for {path}"));
                }
                if !text.ends_with('\n') || text.contains('\r') {
                    return Err(format!("changed line endings in {path}"));
                }
                let mut unique = BTreeSet::new();
                for line in lines.lines() {
                    if !unique.insert(line) || !self.lines[slot].contains(line) {
                        return Err(format!("unexpected line in {path}: {line}"));
                    }
                    seen.insert(line.to_owned());
                }
            }
            if let Some(missing) = self.lines[slot].difference(&seen).next() {
                return Err(format!("lost edit in {path}: {missing}"));
            }
        }
        if private != self.private {
            return Err(format!(
                "private files differ: expected {:?}, got {:?}",
                self.private.keys(),
                private.keys()
            ));
        }
        Ok(())
    }
}

pub fn valid(peers: usize, events: &[Timed]) -> bool {
    events.len() <= 64 && Model::default().plan(peers, events).is_some()
}

fn settle(world: &World, peers: usize) -> Result<()> {
    // A pull can queue a conflict copy or free a name for a deferred
    // installation. The latter advances no server writes on its own.
    for _ in 0..=peers + 2 {
        let before = world.writes();
        world.pull_all()?;
        world.push_all()?;
        if world.writes() == before && world.cursors_aligned() {
            return Ok(());
        }
    }
    Err("sync did not settle after healing".into())
}

pub fn execute(
    mut world: World,
    peers: usize,
    events: &[Timed],
    activity: &mut Activity,
    race_edits: bool,
) -> Result<Files> {
    let mut model = Model::default();
    let steps = model.plan(peers, events).ok_or("invalid timeline")?;
    for path in SHARED {
        world.write(0, path, BASE.as_bytes().to_vec())?;
    }
    world.push(0)?;
    world.pull_all()?;
    let initial = world.verify_store(0)?;
    world.play(steps, activity, race_edits)?;
    settle(&world, peers)?;
    let files = world.files(0);
    let ids = world.verify_store(0)?;
    for path in SHARED {
        if !files.contains_key(path) || ids.get(path) != initial.get(path) {
            return Err(format!("shared note identity lost: {path}"));
        }
    }
    let before = world.writes();
    let fresh = world.join()?;
    world.pull(fresh)?;
    for i in 0..=fresh {
        let replica = world.files(i);
        if let Some(path) = files
            .keys()
            .chain(replica.keys())
            .find(|path| files.get(*path) != replica.get(*path))
        {
            return Err(format!("peers 0 and {i} diverged at {path} after healing"));
        }
        if world.verify_store(i)? != ids {
            return Err(format!(
                "peer {i} has different file identities after healing"
            ));
        }
        world.scan(i)?;
        world.push(i)?;
        if world.files(i) != files || world.verify_store(i)? != ids || world.writes() != before {
            return Err(format!("peer {i} rescan not stable"));
        }
    }
    model.verify(&files)?;
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_quiet_round_can_still_have_a_deferred_name_to_install() -> Result<()> {
        let world = World::new(2, |ready| ready[0])?;
        world.write(0, "note.md", b"old".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        world.rename(0, "note.md", "temp.md")?;
        world.push(0)?;
        world.write(0, "note.md", b"new".to_vec())?;
        world.push(0)?;
        world.delete(0, "temp.md")?;
        world.push(0)?;
        let before = world.writes();
        settle(&world, 2)?;
        assert_eq!(world.writes(), before);
        assert_eq!(world.verify_store(1)?, world.verify_store(0)?);
        assert_eq!(
            world.files(1),
            Files::from([("note.md".into(), b"new".to_vec())])
        );
        Ok(())
    }

    #[test]
    fn rejects_invalid_timing_paths_and_duplicate_intents() {
        let event = |delay, action| Timed {
            peer: 0,
            delay,
            action,
        };
        assert!(!valid(2, &[event(0, Action::Push)]));
        assert!(!valid(2, &[event(9, Action::Pull)]));
        assert!(!valid(2, &[event(1, Action::Move)]));
        assert!(!valid(2, &[event(1, Action::Append(2, 0))]));
        assert!(!valid(2, &vec![event(1, Action::Create(2)); 2]));
        assert!(!valid(2, &vec![event(1, Action::Pull); 65]));
    }

    #[test]
    fn convergence_alone_does_not_prove_edit_preservation() {
        let mut model = Model::default();
        model
            .plan(
                2,
                &[Timed {
                    peer: 1,
                    delay: 1,
                    action: Action::Append(0, 9),
                }],
            )
            .unwrap();
        let mut files = Files::from([(SHARED[0].into(), BASE.as_bytes().to_vec())]);
        assert!(model.verify(&files).unwrap_err().contains("lost edit"));
        files.insert(
            "team (conflict other).md".into(),
            format!("{BASE}peer 1 edit 9\n").into_bytes(),
        );
        model.verify(&files).unwrap();
        let extra = "team (conflict duplicate).md";
        for suffix in ["peer 1 edit 9\n", "", "peer 1 edit 9", "peer 1 edit 9\r\n"] {
            files.insert(extra.into(), format!("{BASE}{suffix}").into_bytes());
            assert!(model.verify(&files).is_err());
        }
        files.remove(extra);
        files.insert(
            SHARED[0].into(),
            format!("{BASE}peer 1 edit 9\npeer 1 edit 9\n").into_bytes(),
        );
        assert!(model.verify(&files).is_err());
    }
}
