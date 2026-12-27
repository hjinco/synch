//! Several edits and reconnects in the same vault. Folders have one writer
//! per round, so their exact contents are independent of the sync order.
use super::{Files, Phase, Random, Result, World, verify_moves};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use sync_simulation_harness::Fault;

const SHARED: &str = "shared.png";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Workload {
    RotatingWriters,
    BinaryConflict,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum Change {
    Save,
    Delete,
    Rename,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
enum After {
    Offline,
    Sync,
    Reopen,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Edit {
    step: u8,
    folder: usize,
    slot: usize,
    change: Change,
    after: After,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Round {
    pub tag: u8,
    pub order: Vec<usize>,
    pub edits: Vec<Edit>,
    pub workload: Workload,
}

pub fn generate(seed: u32, workload: Workload) -> Vec<Round> {
    let mut rng = Random(seed);
    let (peers, count, steps) = match workload {
        Workload::RotatingWriters => (3, 4, 12),
        Workload::BinaryConflict => {
            let peers = 2 + rng.pick(4);
            (peers, 3, peers * 2)
        }
    };
    let mut exists = vec![[false; 2]; peers];
    let mut rounds = Vec::new();
    for tag in 0..count {
        let mut edits = Vec::new();
        for step in 0..steps {
            let folder = rng.pick(peers);
            let slot = rng.pick(2);
            let files = &mut exists[folder];
            let change = match rng.pick(4) {
                0 if files[slot] => {
                    files[slot] = false;
                    Change::Delete
                }
                1 if files[slot] && !files[1 - slot] => {
                    files.swap(0, 1);
                    Change::Rename
                }
                _ => {
                    files[slot] = true;
                    Change::Save
                }
            };
            let after = match (workload, rng.pick(4)) {
                (Workload::BinaryConflict, 0) => After::Reopen,
                (Workload::BinaryConflict, 1) | (Workload::RotatingWriters, 0) => After::Sync,
                _ => After::Offline,
            };
            edits.push(Edit {
                step: step as u8,
                folder,
                slot,
                change,
                after,
            });
        }
        let mut order: Vec<_> = (0..peers).collect();
        if workload == Workload::BinaryConflict {
            for i in (1..peers).rev() {
                order.swap(i, rng.pick(i + 1));
            }
        } else {
            order.rotate_left(rng.pick(peers));
        }
        rounds.push(Round {
            tag,
            order,
            edits,
            workload,
        });
    }
    rounds
}

// A shrink must keep every move and deletion legal on the surviving paths.
// Use the original step and round numbers for all versions, even after reduction.
pub fn valid(rounds: &[Round]) -> bool {
    let Some(first) = rounds.first() else {
        return true;
    };
    let peers = first.order.len();
    if !(2..=5).contains(&peers) || rounds.len() > 4 {
        return false;
    }
    let mut files = BTreeSet::new();
    let mut tags = BTreeSet::new();
    for round in rounds {
        if round.workload != first.workload
            || !tags.insert(round.tag)
            || round.edits.len() > 12
            || round.order.len() != peers
            || !(0..peers).all(|peer| round.order.contains(&peer))
        {
            return false;
        }
        let mut steps = BTreeSet::new();
        for edit in &round.edits {
            if edit.slot > 1 || edit.folder >= peers || !steps.insert(edit.step) {
                return false;
            }
            let path = (edit.folder, edit.slot);
            match edit.change {
                Change::Save => {
                    files.insert(path);
                }
                Change::Delete => {
                    if !files.remove(&path) {
                        return false;
                    }
                }
                Change::Rename => {
                    if !files.remove(&path) || !files.insert((edit.folder, 1 - edit.slot)) {
                        return false;
                    }
                }
            }
        }
    }
    true
}

#[derive(Default)]
struct Model {
    files: Files,
    // A new name gets its identity from the first verified publication.
    // Later saves and moves must retain it, even if all replicas agree otherwise.
    ids: BTreeMap<String, String>,
}

impl Model {
    fn rename(&mut self, from: &str, to: String) -> Result<()> {
        let body = self.files.remove(from).ok_or("missing move source")?;
        if let Some(id) = self.ids.remove(from) {
            self.ids.insert(to.clone(), id);
        }
        self.files.insert(to, body);
        Ok(())
    }

    fn observe(&mut self, ids: BTreeMap<String, String>) -> Result<()> {
        verify_moves(&self.ids, &ids)?;
        self.ids = ids;
        Ok(())
    }
}

impl Round {
    fn edit_folders(&self, world: &mut World, expected: &mut Model) -> Result<()> {
        for edit in &self.edits {
            let (folder, slot) = (edit.folder, edit.slot);
            let writer = match self.workload {
                Workload::BinaryConflict => folder,
                Workload::RotatingWriters => (folder + self.tag as usize) % self.order.len(),
            };
            let path = format!("{folder}/{slot}.md");
            match edit.change {
                Change::Save => {
                    let body = format!("내용 {}/{}", self.tag, edit.step).into_bytes();
                    world.write(writer, &path, body.clone())?;
                    expected.files.insert(path, body);
                }
                Change::Delete => {
                    world.delete(writer, &path)?;
                    expected.files.remove(&path);
                    expected.ids.remove(&path);
                }
                Change::Rename => {
                    let to = format!("{folder}/{}.md", 1 - slot);
                    world.rename(writer, &path, &to)?;
                    expected.rename(&path, to)?;
                }
            }
            match edit.after {
                After::Offline => (),
                After::Sync => world.sync_once(writer)?,
                After::Reopen => world.reopen(writer)?,
            }
        }
        Ok(())
    }

    fn compete(&self, world: &mut World, expected: &mut Files) -> Result<()> {
        let version = |peer: usize| vec![0xff, self.tag, peer as u8];
        for &peer in &self.order {
            world.write(peer, SHARED, version(peer))?;
        }
        let winner = self.order[0];
        world.interrupt(winner, Fault::AfterCommit)?;
        world.sync_once(winner)?;
        expected.insert(SHARED.to_owned(), version(winner));

        // Crash the first reader during installation. Each losing writer
        // must publish exactly one new copy, including after the restart.
        world.interrupt(self.order[1], Fault::AfterWrite)?;
        for &peer in &self.order[1..] {
            world.sync_once(peer)?;
            let files = world.files(peer);
            let mut copies = files.iter().filter(|(path, _)| {
                path.starts_with("shared (conflict ")
                    && path.ends_with(").png")
                    && !expected.contains_key(*path)
            });
            let (name, bytes) = copies.next().ok_or("missing conflict copy")?;
            if copies.next().is_some() || *bytes != version(peer) {
                return Err(format!("incorrect conflict copies on peer {peer}").into());
            }
            expected.insert(name.clone(), version(peer));
        }
        world.pull_all()
    }
}

pub fn execute(mut world: World, rounds: &[Round], phase: &mut Phase) -> Result<Files> {
    let mut expected = Model::default();
    if rounds[0].workload == Workload::BinaryConflict {
        expected.files.insert(SHARED.to_owned(), vec![0xff]);
        expected.ids = world.seed(&[(SHARED, &[0xff])])?;
    }
    for (i, round) in rounds.iter().enumerate() {
        *phase = Phase::Offline(round.workload, round.tag);
        round.edit_folders(&mut world, &mut expected)?;
        match round.workload {
            Workload::BinaryConflict => round.compete(&mut world, &mut expected.files)?,
            Workload::RotatingWriters => world.sync_sequence(&round.order)?,
        }
        expected.observe(world.expect_snapshot(&expected.files)?)?;
        // A fresh peer joins only after the last round. Earlier rescans
        // must leave both the device set and the shared vault unchanged.
        if i + 1 == rounds.len() {
            world.expect_stable()?;
            break;
        }
        let before = world.writes();
        for &peer in &round.order {
            world.sync_once(peer)?;
        }
        if world.writes() != before || world.expect_snapshot(&expected.files)? != expected.ids {
            return Err("offline round changed after rescan".into());
        }
    }
    Ok(expected.files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        replay::{Trace, record},
        scenarios::Scenario,
    };

    fn check(seed: u32, workload: Workload) {
        let mut s = Scenario::generate(seed);
        s.rounds = generate(seed, workload);
        s.timeline = None;
        let run = record(s);
        let expected = run
            .result
            .unwrap_or_else(|e| panic!("{workload:?} seed {seed}: {e}"));
        assert!(expected.offline.is_some());
        let trace: Trace =
            serde_json::from_slice(&serde_json::to_vec(&run.trace).unwrap()).unwrap();
        assert_eq!(trace.replay().unwrap(), expected);
    }

    #[test]
    fn seeded_conflicts_survive_crashes_and_reconnects() {
        let first = std::env::var("SYNCH_TEST_SEED").unwrap_or_else(|_| "1".into());
        let count = std::env::var("SYNCH_TEST_SEEDS").unwrap_or_else(|_| "8".into());
        for seed in crate::range(&first, &count).unwrap() {
            check(seed, Workload::BinaryConflict);
        }
    }

    #[test]
    fn seeded_offline_edits_survive_rotating_writers_and_reconnects() {
        for seed in [1, 17, 42, 2026] {
            check(seed, Workload::RotatingWriters);
        }
    }

    #[test]
    fn generated_orders_are_permutations_and_replay_requires_legal_edits() {
        let mut sizes = BTreeSet::new();
        for seed in 1..=256 {
            for workload in [Workload::RotatingWriters, Workload::BinaryConflict] {
                let rounds = generate(seed, workload);
                assert!(valid(&rounds), "seed {seed}, {workload:?}");
                sizes.insert(rounds[0].order.len());
            }
        }
        assert_eq!(sizes, BTreeSet::from([2, 3, 4, 5]));
        let good = generate(1, Workload::RotatingWriters);
        for corrupt in [
            |r: &mut Round| r.order[1] = r.order[0],
            |r: &mut Round| r.order[0] = r.order.len(),
            |r: &mut Round| r.edits[0].slot = 2,
            |r: &mut Round| r.edits[0].folder = r.order.len(),
            |r: &mut Round| r.edits[0].change = Change::Delete,
            |r: &mut Round| r.edits[0].change = Change::Rename,
            |r: &mut Round| r.edits[0].step = r.edits[1].step,
            |r: &mut Round| r.workload = Workload::BinaryConflict,
            |r: &mut Round| r.tag = 1,
        ] {
            let mut invalid = good.clone();
            corrupt(&mut invalid[0]);
            assert!(!valid(&invalid));
        }
    }

    #[test]
    fn reusing_a_moved_name_cannot_swap_histories_between_rounds() -> Result<()> {
        let mut expected = Model::default();
        expected.files.insert("old.md".into(), b"same".to_vec());
        expected.observe(BTreeMap::from([("old.md".into(), "original".into())]))?;
        expected.rename("old.md", "moved.md".into())?;
        expected.files.insert("old.md".into(), b"same".to_vec());
        let ids = |old: &str, moved: &str| {
            BTreeMap::from([
                ("old.md".into(), old.into()),
                ("moved.md".into(), moved.into()),
            ])
        };
        assert!(expected.observe(ids("original", "new")).is_err());
        expected.observe(ids("new", "original"))
    }

    #[test]
    fn shrinking_keeps_the_move_source_and_original_versions_across_rounds() {
        let mut s = Scenario::generate(7);
        let mut rounds = generate(7, Workload::RotatingWriters);
        let save = Edit {
            step: 2,
            folder: 1,
            slot: 0,
            change: Change::Save,
            after: After::Offline,
        };
        rounds[0].edits = vec![
            Edit {
                step: 1,
                folder: 2,
                ..save
            },
            save,
        ];
        rounds[1].edits = vec![Edit {
            step: 5,
            change: Change::Rename,
            ..save
        }];
        rounds[2].edits.clear();
        rounds.truncate(3);
        s.rounds = rounds;
        let reduced = crate::shrink::minimize(s, |s| {
            assert!(s.valid());
            Ok(s.rounds.iter().any(|r| r.tag == 1 && !r.edits.is_empty()))
        })
        .unwrap();
        assert_eq!(reduced.rounds.len(), 2);
        assert_eq!(reduced.rounds[0].edits.len(), 1);
        assert_eq!(reduced.rounds[0].edits[0].step, 2);
        assert_eq!(reduced.rounds[1].edits[0].step, 5);
    }
}
