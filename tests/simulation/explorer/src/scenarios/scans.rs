//! Race one filesystem action against a specific stage of a real scan.
//! Each trial has a distinct published source so shrinking can remove any
//! earlier trial without changing the remaining names or contents.
use super::{Files, Phase, Random, Result, World};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use sync_simulation_harness::{
    Activity, LocalSnapshot, ScanActivity, ScanEdit, ScanEnd, ScanStage, Watcher,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
enum Edit {
    Save,
    SameStat,
    Replace,
    Recreate,
    Create,
    Delete,
    Rename,
    ChangeCase,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trial {
    tag: u8,
    peer: usize,
    stage: ScanStage,
    edit: Edit,
    watcher: Watcher,
    end: ScanEnd,
}

impl Trial {
    fn source(self) -> String {
        format!("note-{}.md", self.tag)
    }

    fn notifications(self) -> usize {
        let queued = matches!(self.watcher, Watcher::Concurrent | Watcher::Duplicate);
        let late = matches!(self.watcher, Watcher::Delayed | Watcher::Duplicate);
        usize::from(queued && self.end != ScanEnd::Restart) + usize::from(late)
    }

    fn before_read_finishes(self) -> bool {
        matches!(
            self.stage,
            ScanStage::Listing | ScanStage::NextPage | ScanStage::Reading
        )
    }

    fn lost_same_stat(self) -> bool {
        self.edit == Edit::SameStat
            && self.notifications() == 0
            && (self.stage == ScanStage::AfterCommit
                || !self.before_read_finishes() && self.end == ScanEnd::Complete)
    }
}

const STAGES: [ScanStage; 6] = [
    ScanStage::Listing,
    ScanStage::NextPage,
    ScanStage::Reading,
    ScanStage::ReadComplete,
    ScanStage::BeforeCommit,
    ScanStage::AfterCommit,
];
const EDITS: [Edit; 8] = [
    Edit::Save,
    Edit::SameStat,
    Edit::Replace,
    Edit::Recreate,
    Edit::Create,
    Edit::Delete,
    Edit::Rename,
    Edit::ChangeCase,
];
const WATCHERS: [Watcher; 4] = [
    Watcher::Concurrent,
    Watcher::Delayed,
    Watcher::Missed,
    Watcher::Duplicate,
];

pub fn generate(peers: usize, rng: &mut Random) -> Vec<Trial> {
    let ends = [
        ScanEnd::Complete,
        ScanEnd::Complete,
        ScanEnd::Cancel,
        ScanEnd::Restart,
    ];
    (0..1 + rng.pick(3))
        .map(|tag| Trial {
            tag: tag as u8,
            peer: rng.pick(peers),
            stage: STAGES[rng.pick(STAGES.len())],
            edit: EDITS[rng.pick(EDITS.len())],
            watcher: WATCHERS[rng.pick(WATCHERS.len())],
            end: ends[rng.pick(ends.len())],
        })
        .collect()
}

pub fn valid(peers: usize, trials: &[Trial]) -> bool {
    let mut tags = BTreeSet::new();
    trials.len() <= 8
        && trials
            .iter()
            .all(|trial| trial.peer < peers && tags.insert(trial.tag))
}

type Ids = BTreeMap<String, String>;

fn entries(files: &Files) -> Vec<(&str, &[u8])> {
    files
        .iter()
        .map(|(path, bytes)| (path.as_str(), bytes.as_slice()))
        .collect()
}

#[derive(Clone)]
struct Model {
    files: Files,
    ids: Ids,
}

impl Model {
    fn rename(&mut self, from: &str, to: &str) {
        let bytes = self.files.remove(from).unwrap();
        let id = self.ids.remove(from).unwrap();
        self.files.insert(to.into(), bytes);
        self.ids.insert(to.into(), id);
    }

    // Only a new file's ID is unknown. Every other identity, including
    // the unrelated files, must match before the next sync.
    fn check(
        &self,
        state: &LocalSnapshot,
        upsert: Option<&str>,
        delete: Option<&String>,
    ) -> Result<Ids> {
        let ids = state.expect_files(&entries(&self.files))?;
        for (path, id) in &self.ids {
            if ids.get(path) != Some(id) {
                return Err(format!("local history changed at {path}").into());
            }
        }
        if !state.upserts().eq(upsert) || !state.deletes().iter().eq(delete) {
            return Err("wrong pending changes before sync".into());
        }
        Ok(ids)
    }
}

impl Trial {
    fn destination(self) -> String {
        match self.edit {
            Edit::Rename => format!("moved/{}", self.source()),
            Edit::ChangeCase => format!("Note-{}.md", self.tag),
            Edit::Create => format!("new-{}.md", self.tag),
            _ => self.source(),
        }
    }

    fn inject(
        self,
        world: &mut World,
        model: &Model,
        bytes: &[u8],
        hit: &mut ScanActivity,
    ) -> Result<LocalSnapshot> {
        let peer = self.peer;
        let path = self.source();
        let destination = self.destination();
        // Warm the other files' metadata. Refresh just this source so
        // even a same-content save needs a read and a local transaction.
        world.scan(peer)?;
        world.write_unnoticed(peer, &path, &model.files[&path]);
        let edit = match self.edit {
            Edit::Save => ScanEdit::Save(&path, bytes),
            Edit::SameStat => ScanEdit::SameStat(&path, bytes),
            Edit::Replace => {
                world.write_unnoticed(peer, ".private/tmp", bytes);
                ScanEdit::Replace(".private/tmp", &path)
            }
            Edit::Recreate => ScanEdit::Recreate(&path, bytes),
            Edit::Create => ScanEdit::Create(&destination, bytes),
            Edit::Delete => ScanEdit::Delete(&path),
            Edit::Rename | Edit::ChangeCase => ScanEdit::Rename(&path, &destination),
        };
        // Fill a listing page without publishing 500 unrelated files.
        let padding = if self.stage == ScanStage::NextPage {
            500
        } else {
            0
        };
        for i in 0..padding {
            world.write_unnoticed(peer, &format!(".private/page/{i}.md"), b"");
        }
        let stopped =
            world.during_scan_traced(peer, self.stage, edit, self.watcher, self.end, hit)?;
        if hit.reached != Some(self.stage) || hit.notifications != self.notifications() {
            return Err("scan or notification missed its boundary".into());
        }
        for i in 0..padding {
            world.delete_unnoticed(peer, &format!(".private/page/{i}.md"))?;
        }
        Ok(stopped)
    }

    fn run(self, world: &mut World, before: &Model, hit: &mut ScanActivity) -> Result<Model> {
        let peer = self.peer;
        let path = self.source();
        let mut destination = self.destination();
        let bytes = match self.edit {
            Edit::SameStat => format!("edit-{}", self.tag).into_bytes(),
            _ => format!("updated-{}", self.tag).into_bytes(),
        };
        let mut expected = before.clone();
        match self.edit {
            Edit::Delete => {
                expected.files.remove(&path);
                expected.ids.remove(&path);
            }
            Edit::Rename | Edit::ChangeCase => expected.rename(&path, &destination),
            _ => {
                expected.files.insert(destination.clone(), bytes.clone());
            }
        }
        let cursor = world.cursor();
        let stopped = self.inject(world, before, &bytes, hit)?;
        let delete = (self.edit == Edit::Delete).then_some(&before.ids[&path]);
        // A changed source invalidates the in-flight read. A new path
        // outside the frozen listing cannot have done so.
        let observed = self.end == ScanEnd::Complete
            && self.before_read_finishes()
            && self.edit != Edit::Create;
        if observed {
            expected.check(&stopped, delete.is_none().then_some(&destination), delete)?;
        } else {
            before.check(&stopped, None, None)?;
            // Each trial fits in one transaction. Even after cancellation
            // that transaction must retain the refreshed source timestamp.
            if (self.stage == ScanStage::AfterCommit || self.end == ScanEnd::Complete)
                && !hit.matched_listing
            {
                return Err("scan failed to persist the listed metadata".into());
            }
        }
        if world.files(peer) != expected.files {
            return Err("scan changed the working copy".into());
        }
        if hit.notifications == 0 && !observed {
            // Check the stale index before any recovery action.
            if world.local_snapshot(peer)? != stopped {
                return Err("unnotified edit changed the stopped scan".into());
            }
            if self.lost_same_stat() {
                // A save after the read can match the exact cached stat.
                // With no notification a later rename is the first new
                // signal. It must publish the new bytes under the old ID.
                destination = format!("moved/{path}");
                world.rename(peer, &path, &destination)?;
                expected.rename(&path, &destination);
            } else {
                world.scan(peer)?;
            }
            world.expect_local(peer, &entries(&expected.files))?;
        }
        let local = world.local_snapshot(peer)?;
        let ids = expected.check(&local, delete.is_none().then_some(&destination), delete)?;
        world.push(peer)?;
        world.pull_all()?;
        expected.ids = world.expect_snapshot(&expected.files)?;
        if expected.ids != ids || world.cursor() != cursor + 1 {
            return Err("scan did not publish exactly one stable edit".into());
        }
        Ok(expected)
    }
}

pub fn execute(
    mut world: World,
    trials: &[Trial],
    activity: &mut Activity,
    phase: &mut Phase,
) -> Result<()> {
    let files: Files = trials
        .iter()
        .map(|t| (t.source(), format!("base-{}", t.tag).into_bytes()))
        .collect();
    let ids = world.seed(&entries(&files))?;
    let mut known: BTreeSet<_> = ids.values().cloned().collect();
    let mut model = Model { files, ids };
    for &trial in trials {
        *phase = Phase::Scan(trial);
        activity.scans.push(Default::default());
        model = trial.run(&mut world, &model, activity.scans.last_mut().unwrap())?;
        if trial.edit == Edit::Create && !known.insert(model.ids[&trial.destination()].clone()) {
            return Err("new file reused a previous identity".into());
        }
    }
    world.expect_stable()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_trials_cover_all_stages_and_validate_before_execution() {
        let mut seen = vec![];
        for seed in 1..=128 {
            let trials = generate(3, &mut Random(seed));
            assert!(!trials.is_empty() && valid(3, &trials));
            seen.extend(trials);
        }
        assert!(
            STAGES
                .iter()
                .all(|stage| seen.iter().any(|t| t.stage == *stage))
        );
        assert!(
            EDITS
                .iter()
                .all(|edit| seen.iter().any(|t| t.edit == *edit))
        );
        assert!(
            WATCHERS
                .iter()
                .all(|watcher| seen.iter().any(|t| t.watcher == *watcher))
        );
        let trial = seen[0];
        assert!(!valid(3, &[trial, trial]));
        assert!(!valid(3, &[Trial { peer: 3, ..trial }]));
        let too_many: Vec<_> = (0..9).map(|tag| Trial { tag, ..trial }).collect();
        assert!(!valid(3, &too_many));
    }

    #[test]
    fn every_generated_scan_schedule_runs_against_the_local_and_remote_models() {
        // Exercise the cross-product in small vaults. Each group mixes
        // editors on opposite replicas and has an independent stable check.
        for stage in STAGES {
            for watcher in WATCHERS {
                for end in [ScanEnd::Complete, ScanEnd::Cancel, ScanEnd::Restart] {
                    let trials: Vec<_> = EDITS
                        .into_iter()
                        .enumerate()
                        .map(|(i, edit)| Trial {
                            tag: i as u8,
                            peer: i % 2,
                            edit,
                            stage,
                            watcher,
                            end,
                        })
                        .collect();
                    assert!(valid(2, &trials));
                    let mut activity = Activity::default();
                    let mut phase = Phase::ScanSetup;
                    execute(World::pair().unwrap(), &trials, &mut activity, &mut phase)
                        .unwrap_or_else(|error| panic!("{phase:?} {error}"));
                    assert_eq!(activity.scans.len(), trials.len());
                }
            }
        }
    }
}
