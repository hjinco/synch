//! Each device can edit the same notes and has a private file for exact
//! rename/delete checks. Unique lines survive either a merge or a conflict.
use super::{Files, Random, Result, World};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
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
    Reuse(u8),
    Save(u8),
    Move,
    MoveBack,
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
    // A move vacates one name. Reusing it blocks all further moves back
    // through that name, even if the current private file is later deleted.
    let mut vacant = vec![0usize; peers];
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
                8 if exists[peer] => {
                    vacant[peer] += 1;
                    Move
                }
                9 if exists[peer] => {
                    exists[peer] = false;
                    Delete
                }
                10..=13 => Append(rng.pick(SHARED.len()), index as u8),
                14 if exists[peer] && vacant[peer] > 0 => {
                    vacant[peer] -= 1;
                    MoveBack
                }
                15 if exists[peer] && vacant[peer] > 0 => {
                    vacant[peer] = 0;
                    Reuse(index as u8)
                }
                16..=19 => Create(index as u8),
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
                    Action::Create(tag) | Action::Reuse(tag) => {
                        let reuse = matches!(step.action, Action::Reuse(_));
                        let path = if reuse {
                            self.private.get(name)?;
                            name.strip_prefix("moved/")?.to_owned()
                        } else {
                            format!("inbox/{i}-{tag}.md")
                        };
                        let bytes = format!("new {i} {tag}\n").into_bytes();
                        if self.private.insert(path.clone(), bytes.clone()).is_some() {
                            return None;
                        }
                        if reuse {
                            Event::Reuse(path, bytes)
                        } else {
                            Event::Create(path, bytes)
                        }
                    }
                    Action::Save(tag) => {
                        let bytes = format!("peer {i} private {tag}\n").into_bytes();
                        self.private.insert(name.clone(), bytes.clone());
                        Event::Save(name.clone(), bytes)
                    }
                    Action::Move | Action::MoveBack => {
                        let bytes = self.private.remove(name)?;
                        let old = name.clone();
                        *name = if matches!(step.action, Action::MoveBack) {
                            old.strip_prefix("moved/")?.to_owned()
                        } else {
                            format!("moved/{old}")
                        };
                        if self.private.insert(name.clone(), bytes).is_some() {
                            return None;
                        }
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

fn verify_moves(expected: &BTreeMap<String, String>, ids: &BTreeMap<String, String>) -> Result<()> {
    for (path, original) in expected {
        if ids.get(path) != Some(original) {
            return Err(format!("moved file lost its history: {path}"));
        }
    }
    Ok(())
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
    let moved = world.play(steps, activity, race_edits)?;
    settle(&world, peers)?;
    let files = world.files(0);
    let ids = world.verify_store(0)?;
    verify_moves(&moved, &ids)?;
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

    fn step(peer: usize, delay: u8, action: Action) -> Timed {
        Timed {
            peer,
            delay,
            action,
        }
    }

    #[test]
    fn generated_moves_can_reverse_or_reuse_only_vacant_names() {
        for racing in [false, true] {
            let mut reversed = false;
            let mut reused = false;
            for seed in 1..=256 {
                let events = generate(3, &mut Random(seed), racing);
                assert!(valid(3, &events), "seed {seed}, racing {racing}");
                reversed |= events.iter().any(|e| matches!(e.action, Action::MoveBack));
                reused |= events.iter().any(|e| matches!(e.action, Action::Reuse(_)));
            }
            assert!(reversed && reused);
        }
    }

    #[test]
    fn an_occupied_old_path_cannot_be_reused_or_overwritten_by_a_move() {
        use Action::*;
        let accepts = |actions: &[Action]| {
            let events: Vec<_> = actions.iter().map(|&a| step(0, 1, a)).collect();
            valid(2, &events)
        };
        assert!(!accepts(&[Save(1), MoveBack]));
        assert!(!accepts(&[Save(1), Reuse(2)]));
        assert!(!accepts(&[Save(1), Move, Delete, Reuse(2)]));
        assert!(!accepts(&[Save(1), Move, Reuse(2), Reuse(3)]));
        assert!(!accepts(&[Save(1), Move, Reuse(2), MoveBack]));
        assert!(accepts(&[Save(1), Move, Reuse(2), Move, MoveBack]));
        assert!(accepts(&[Save(1), Move, Move, MoveBack, MoveBack]));
    }

    #[test]
    fn reusing_a_dispatched_rename_source_preserves_both_files() -> Result<()> {
        use Action::*;
        let mut scenario = super::super::Scenario::generate_with_edits(1_630_415_598, true);
        scenario.actions = vec![(1, super::super::Action::Save(11))];
        scenario.timeline = Some(vec![
            step(3, 6, Pull),
            step(2, 1, Disconnect),
            step(0, 8, Save(8)),
            step(2, 1, Save(12)),
            step(0, 6, Restart),
            step(0, 7, Arm(Fault::AfterWrite, 1)),
            step(0, 2, Append(1, 38)),
            step(2, 6, Move),
            step(0, 1, Move),
            step(0, 2, Save(44)),
            step(0, 8, Reuse(45)),
        ]);
        let run = crate::replay::record(scenario);
        let outcome = run.result?;
        let files = outcome.timeline.as_ref().unwrap();
        assert_eq!(files["personal-0.md"], b"new 0 45\n");
        assert_eq!(files["moved/personal-0.md"], b"peer 0 private 44\n");
        let activity = run.trace.activity.as_ref().unwrap();
        assert!(activity.retries >= 2 && activity.faults.is_empty());
        assert_eq!(run.trace.replay()?, outcome);
        Ok(())
    }

    #[test]
    fn reusing_a_published_name_keeps_history_on_the_moved_file() -> Result<()> {
        let mut world = World::new(2, |ready| ready[0])?;
        let from = "personal-0.md";
        let to = "moved/personal-0.md";
        world.write(0, from, b"existing".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?[from].clone();
        let event = |event| Step {
            peer: 0,
            delay: 2,
            event,
        };
        let mut activity = Activity::default();
        let moved = world.play(
            vec![
                event(Event::Rename(from.into(), to.into())),
                event(Event::Arm(Fault::AfterCommit, 0)),
                event(Event::Push),
                event(Event::Reuse(from.into(), b"replacement".to_vec())),
                event(Event::Push),
            ],
            &mut activity,
            true,
        )?;
        assert_eq!(activity.faults.len(), 1);
        settle(&world, 2)?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(ids[to], original);
        assert_ne!(ids[from], original);
        assert_eq!(world.files(0)[to], b"existing");
        assert_eq!(world.files(0)[from], b"replacement");
        verify_moves(&moved, &ids)?;
        // Matching contents and agreement between all replicas would
        // not detect a swap of the original and the new file's history.
        let swapped = BTreeMap::from([
            (from.into(), ids[to].clone()),
            (to.into(), ids[from].clone()),
        ]);
        assert!(verify_moves(&moved, &swapped).is_err());
        Ok(())
    }

    #[test]
    fn saving_a_moved_replacement_after_restart_keeps_both_edits() -> Result<()> {
        use super::super::NOTE;

        // A restart interrupts conflict publication. The next save lands
        // before the installation and the conflict copy have durable IDs.
        const MOVED: &str = "new/one.md";
        const MINE: &[u8] = b"mine\nmiddle\nlast\n";
        let mut order = Random(0x4d4a_e09f);
        let mut world = World::new(4, move |ready| ready[order.pick(ready.len())])?;
        world.write(0, NOTE, b"first\nmiddle\nlast\n".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?[NOTE].clone();
        world.write(0, NOTE, b"remote\nmiddle\nlast\n".to_vec())?;
        world.write(1, NOTE, MINE.to_vec())?;
        for peer in 0..2 {
            world.rename(peer, NOTE, MOVED)?;
        }
        world.reopen(1)?;
        world.push(0)?;

        let at = |delay, event| Step {
            peer: 1,
            delay,
            event,
        };
        let mut activity = Activity::default();
        world.play(
            vec![
                at(1, Event::Pull),
                at(7, Event::Restart),
                at(6, Event::Pull),
                at(7, Event::Pull),
                at(6, Event::Append(MOVED.into(), b"third save\n".to_vec())),
                at(5, Event::Push),
                at(7, Event::Pull),
            ],
            &mut activity,
            true,
        )?;
        assert_eq!(activity.cancelled, 1);
        assert_eq!(activity.edits_during_sync, 1);
        settle(&world, 4)?;
        let files = world.files(0);
        let ids = world.verify_store(0)?;
        assert_eq!(ids[MOVED], original);
        assert_eq!(files[MOVED], b"remote\nmiddle\nlast\nthird save\n");
        assert_eq!(files.len(), 2);
        let (name, bytes) = files.iter().find(|(p, _)| p.as_str() != MOVED).unwrap();
        assert!(name.starts_with("new/one (conflict "));
        assert_ne!(ids[name], original);
        assert_eq!(bytes, MINE);
        let fresh = world.join()?;
        world.pull(fresh)?;
        for peer in 0..=fresh {
            assert_eq!(world.files(peer), files);
            assert_eq!(world.verify_store(peer)?, ids);
        }
        Ok(())
    }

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
