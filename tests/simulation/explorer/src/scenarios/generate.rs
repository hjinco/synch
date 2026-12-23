use serde::{Deserialize, Serialize};
use sync_simulation_harness::Fault;

// xorshift32 is only used for synthetic inputs and scheduling, never encryption.
pub struct Random(pub u32);
impl Random {
    pub fn pick(&mut self, count: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 17;
        self.0 ^= self.0 << 5;
        self.0 as usize % count
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Race {
    Merge,
    ConcurrentMerge,
    EditDuringDownload,
    RenameFirst,
    EditBeforeRename,
    DeleteFirst,
    EditBeforeDelete,
    Overlap,
}

#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub enum Action {
    Save(u8),
    Rename,
    Delete,
    Reopen,
    Push,
    Pull,
    Scan,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scenario {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config: Option<sync_simulation_host::Config>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeline: Option<Vec<super::timeline::Timed>>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub scans: Vec<super::scans::Trial>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rounds: Vec<super::rounds::Round>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub race_edits: bool,
    pub seed: u32,
    pub peers: usize,
    pub fault: Fault,
    pub actions: Vec<(usize, Action)>,
    pub race: Race,
    pub writers: [usize; 2],
}

impl Scenario {
    pub fn generate(seed: u32) -> Self {
        Self::generate_with_edits(seed, false)
    }

    pub fn generate_with_edits(seed: u32, race_edits: bool) -> Self {
        use super::rounds::{Workload, generate};
        use Action::*;
        use Race::*;
        let mut rng = Random(seed);
        let peers = 2 + rng.pick(3);
        let faults = [
            Fault::NetworkError,
            Fault::WriteError,
            Fault::AfterCommit,
            Fault::AfterWrite,
        ];
        let fault = faults[rng.pick(faults.len())];
        let mut races = vec![
            Merge,
            ConcurrentMerge,
            RenameFirst,
            EditBeforeRename,
            DeleteFirst,
            EditBeforeDelete,
            Overlap,
        ];
        if race_edits {
            races.push(EditDuringDownload);
        }
        let race = races[rng.pick(races.len())];
        let first = rng.pick(peers);
        let second = (first + 1 + rng.pick(peers - 1)) % peers;
        let mut actions = Vec::new();
        let mut exists = vec![false; peers];
        for step in 0..(6 + rng.pick(12)) {
            let i = rng.pick(peers);
            let action = match rng.pick(9) {
                0 if exists[i] => Rename,
                1 if exists[i] => {
                    exists[i] = false;
                    Delete
                }
                2 => Reopen,
                3 => Push,
                4 => Pull,
                5 => Scan,
                _ => {
                    exists[i] = true;
                    Save(step as u8)
                }
            };
            actions.push((i, action));
        }
        Self {
            config: None,
            timeline: Some(super::timeline::generate(peers, &mut rng, race_edits)),
            scans: if race_edits {
                super::scans::generate(peers, &mut rng)
            } else {
                vec![]
            },
            // Extend these races with repeated reconnects in a separate
            // vault, leaving the original schedule and peer count intact.
            rounds: match race {
                Overlap => generate(seed, Workload::BinaryConflict),
                RenameFirst => generate(seed, Workload::RotatingWriters),
                _ => vec![],
            },
            race_edits,
            seed,
            peers,
            fault,
            actions,
            race,
            writers: [first, second],
        }
    }

    pub fn valid(&self) -> bool {
        if self.seed == 0
            || (self.race_edits && self.timeline.is_none())
            || (!self.race_edits && !self.scans.is_empty())
            || !(2..=4).contains(&self.peers)
            || !super::rounds::valid(&self.rounds)
            || !super::scans::valid(self.peers, &self.scans)
            || self
                .timeline
                .as_ref()
                .is_some_and(|steps| !super::timeline::valid(self.peers, steps))
            || self.actions.len() > 32
            || self.writers[0] == self.writers[1]
            || self.writers.iter().any(|&i| i >= self.peers)
        {
            return false;
        }
        let mut exists = vec![false; self.peers];
        for &(i, action) in &self.actions {
            if i >= self.peers {
                return false;
            }
            match action {
                Action::Save(_) => exists[i] = true,
                Action::Rename | Action::Delete if !exists[i] => return false,
                Action::Delete => exists[i] = false,
                _ => (),
            }
        }
        true
    }
}
