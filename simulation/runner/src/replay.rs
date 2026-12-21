use crate::scenarios::{self, Outcome, Random, Scenario};
use serde::{Deserialize, Serialize};
use std::{
    cell::RefCell,
    panic::{AssertUnwindSafe, catch_unwind},
    rc::Rc,
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Decision {
    ready: Vec<u64>,
    selected: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trace {
    pub scenario: Scenario,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<sync_simulation_host::harness::Activity>,
    decisions: Vec<Decision>,
}

pub struct Run {
    pub trace: Trace,
    pub result: Result<Outcome, String>,
}

pub fn record(s: Scenario) -> Run {
    let mut random = Random(s.seed.rotate_left(13));
    run(s, move |ready| ready[random.pick(ready.len())])
}

impl Trace {
    pub fn replay(self) -> Result<Outcome, String> {
        let mut selected = self
            .decisions
            .iter()
            .map(|d| d.selected)
            .collect::<Vec<_>>()
            .into_iter();
        let run = run(self.scenario, move |ready| {
            // Never send an invalid ticket to the clock. Comparing the actual
            // trace below catches missing, extra and unavailable choices.
            selected
                .next()
                .filter(|id| ready.contains(id))
                .unwrap_or(ready[0])
        });
        if run.trace.decisions != self.decisions {
            let step = self
                .decisions
                .iter()
                .zip(&run.trace.decisions)
                .take_while(|(expected, actual)| expected == actual)
                .count();
            return Err(format!("replay diverged at I/O choice {step}"));
        }
        if self.activity != run.trace.activity {
            return Err("replay diverged in device activity".into());
        }
        run.result
    }
}

fn run(s: Scenario, mut select: impl FnMut(&[u64]) -> u64 + 'static) -> Run {
    let log = Rc::new(RefCell::new(Vec::new()));
    let decisions = log.clone();
    let choose = move |ready: &[u64]| {
        let selected = select(ready);
        decisions.borrow_mut().push(Decision {
            ready: ready.to_vec(),
            selected,
        });
        selected
    };
    let mut activity = None;
    let result = if s.valid() {
        catch_unwind(AssertUnwindSafe(|| {
            scenarios::execute(&s, &mut activity, choose)
        }))
        .unwrap_or_else(|payload| {
            let msg = payload
                .downcast_ref::<String>()
                .map(String::as_str)
                .or_else(|| payload.downcast_ref::<&str>().copied())
                .unwrap_or("unknown panic");
            Err(format!("simulation panic: {msg}"))
        })
    } else {
        Err("invalid scenario".into())
    };
    Run {
        trace: Trace {
            scenario: s,
            activity,
            decisions: log.take(),
        },
        result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenarios::Race::*;
    use sync_simulation_host::harness::Fault::*;

    #[test]
    fn all_faults_and_races_converge_and_replay_with_fresh_keys() {
        let generated: Vec<_> = (1..=512).map(Scenario::generate).collect();
        let mut hits = Vec::new();
        let mut concurrent = 0;
        let mut offline = 0;
        let mut cancelled = 0;
        let faults = [AfterWrite, AfterCommit, NetworkError, WriteError];
        for fault in faults {
            for race in [
                Merge,
                ConcurrentMerge,
                RenameFirst,
                EditBeforeRename,
                DeleteFirst,
                EditBeforeDelete,
                Overlap,
            ] {
                let s = generated
                    .iter()
                    .find(|s| s.fault == fault && s.race == race)
                    .unwrap_or_else(|| panic!("generator missed {fault:?} {race:?}"));
                let run = record(s.clone());
                let expected = run
                    .result
                    .unwrap_or_else(|e| panic!("{fault:?} {race:?}: {e}"));
                let activity = run.trace.activity.as_ref().unwrap();
                assert_eq!(activity.events, s.timeline.as_ref().unwrap().len());
                hits.extend_from_slice(&activity.faults);
                concurrent += activity.edits_during_sync;
                offline += activity.offline_edits;
                cancelled += activity.cancelled;
                let json = serde_json::to_vec(&run.trace).unwrap();
                let trace: Trace = serde_json::from_slice(&json).unwrap();
                assert_eq!(trace.replay().unwrap(), expected);
            }
        }
        assert!(offline > 0 && concurrent > 0 && cancelled > 0);
        for point in faults {
            assert!(
                hits.iter()
                    .any(|&(step, _, fault)| step > 0 && fault == point),
                "missing {point:?}"
            );
        }
        assert!(hits.iter().any(|&(_, peer, _)| peer > 0));
    }

    #[test]
    fn interrupted_scans_and_superseded_downloads_recover() {
        for seed in [19, 22, 519, 4098, 5540, 9515, 932_024_701] {
            let run = record(Scenario::generate(seed));
            run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
        }
    }

    #[test]
    fn racing_edits_survive_conflict_publication_restarts_and_offline_renames() {
        for seed in [
            1,
            10,
            12,
            16,
            23,
            59,
            60,
            64,
            71,
            75,
            82,
            91,
            96,
            99,
            74_183_299,
            1_007_229_159,
            1_365_043_304,
            2_749_459_367,
        ] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            let activity = run.trace.activity.as_ref().unwrap();
            assert!(activity.edits_during_sync > 0);
            if seed == 99 {
                assert!(activity.offline_edits > 0);
            }
            if matches!(seed, 1_365_043_304 | 2_749_459_367) {
                // Snapshot readers detect the change before the upload completes.
                assert!(activity.retries > 0);
            }
            if seed == 10 {
                // Cover a stale path retry independently of injected failures.
                assert!(activity.offline_edits > 0);
                assert!(activity.faults.is_empty());
                assert!(activity.retries > 0);
            }
            if seed == 64 {
                assert!(
                    activity
                        .faults
                        .iter()
                        .any(|&(_, _, fault)| fault == AfterWrite)
                );
            }
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn reusing_a_name_offline_can_cancel_a_dispatched_move_after_restart() {
        let run = record(Scenario::generate_with_edits(2_006_736_385, true));
        let expected = run.result.unwrap();
        let activity = run.trace.activity.as_ref().unwrap();
        assert!(activity.offline_edits > 0 && activity.cancelled > 0);
        let files = expected.timeline.as_ref().unwrap();
        assert_eq!(files["personal-2.md"], b"new 2 34\n");
        assert_eq!(files["moved/personal-2.md"], b"peer 2 private 21\n");
        assert_eq!(run.trace.replay().unwrap(), expected);
    }

    #[test]
    fn offline_moves_across_a_lost_watcher_keep_the_published_history() {
        for seed in [2_058_511_959, 3_808_786_915, 4_010_469_676] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn a_restart_after_a_receipt_does_not_lose_a_pending_rename_or_delete() {
        for seed in [1_517_645_894, 1_676_092_577, 3_320_992_503, 3_953_469_940] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn racing_edits_survive_a_gap_in_the_interrupted_notes_history() {
        for seed in [500_134_710, 2_228_592_789] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn a_scan_racing_an_append_retries_with_the_current_note_size() {
        // A scan inside a pull and a standalone watcher rescan, respectively.
        for seed in [3_878_743_001, 3_011_989_412] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            assert!(run.trace.activity.as_ref().unwrap().retries > 0);
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn rescanning_a_reopened_upload_avoids_repeating_a_stale_read() {
        // Refreshing this draft during rollback prevents two retries after
        // the final save. There are no injected failures in this schedule.
        let run = record(Scenario::generate_with_edits(591_684_164, true));
        let expected = run.result.unwrap();
        let activity = run.trace.activity.as_ref().unwrap();
        assert!(activity.edits_during_sync > 0);
        assert!(activity.faults.is_empty());
        assert_eq!(activity.retries, 0);
        assert_eq!(run.trace.replay().unwrap(), expected);
    }

    #[test]
    fn rescanning_an_offline_rename_avoids_a_second_retry() {
        let run = record(Scenario::generate_with_edits(1_457_629_037, true));
        let expected = run.result.unwrap();
        let activity = run.trace.activity.as_ref().unwrap();
        assert!(activity.edits_during_sync > 0 && activity.offline_edits > 0);
        assert!(activity.faults.is_empty());
        assert_eq!(activity.retries, 1);
        let files = expected.timeline.as_ref().unwrap();
        assert_eq!(files["moved/personal-0.md"], b"peer 0 private 2\n");
        assert_eq!(files["moved/personal-1.md"], b"peer 1 private 14\n");
        assert_eq!(run.trace.replay().unwrap(), expected);
    }

    #[test]
    fn one_rescan_can_expose_another_deferred_edit_on_the_same_device() {
        for seed in [75, 2_762_002_507, 3_267_653_025, 4_124_782_545] {
            let run = record(Scenario::generate_with_edits(seed, true));
            let expected = run.result.unwrap_or_else(|e| panic!("seed {seed}: {e}"));
            let activity = run.trace.activity.as_ref().unwrap();
            assert!(activity.edits_during_sync > 0 && activity.retries >= 2);
            if seed == 2_762_002_507 {
                // This schedule reaches an armed network failure. Check
                // its recovery separately from the two fault-free runs.
                assert_eq!(activity.faults, [(14, 0, NetworkError)]);
                assert!(activity.retries > run.trace.scenario.peers);
            } else if matches!(seed, 75 | 3_267_653_025) {
                // With more retries than peers and no injected faults,
                // at least one device had to handle two stale reads.
                assert!(activity.faults.is_empty());
                assert!(activity.retries > run.trace.scenario.peers);
            }
            assert_eq!(run.trace.replay().unwrap(), expected);
        }
    }

    #[test]
    fn changed_activity_invalidates_an_otherwise_identical_replay() {
        let mut run = record(Scenario::generate(519));
        run.trace.activity.as_mut().unwrap().faults.clear();
        assert_eq!(
            run.trace.replay().unwrap_err(),
            "replay diverged in device activity"
        );
    }

    #[test]
    fn same_seed_repeats_choices_and_opposite_schedules_preserve_both_edits() {
        let mut s = Scenario::generate(7);
        s.timeline = None;
        s.race = ConcurrentMerge;
        s.actions.clear();
        let first = record(s.clone());
        let again = record(s.clone());
        assert!(!first.trace.decisions.is_empty());
        assert_eq!(first.trace.decisions, again.trace.decisions);
        assert_eq!(first.result.unwrap(), again.result.unwrap());
        let early = run(s.clone(), |ready| ready[0]);
        let late = run(s, |ready| *ready.last().unwrap());
        assert_ne!(early.trace.decisions, late.trace.decisions);
        let (early, late) = (early.result.unwrap(), late.result.unwrap());
        assert_eq!(early.files, late.files);
        // FIFO admits both uploads before the first commit. LIFO lets one
        // peer finish, so the other is rejected before it can submit a commit.
        let (_, _, early_commits) = early.writes;
        let (_, _, late_commits) = late.writes;
        assert_eq!(early_commits, late_commits + 1);
    }

    #[test]
    fn replay_rejects_unavailable_mismatched_missing_and_trailing_choices() {
        let original = record(Scenario::generate(7)).trace;
        for change in 0..4 {
            let mut decisions = original.decisions.clone();
            match change {
                0 => decisions[0].selected = 0,
                1 => decisions[0].ready.clear(),
                2 => {
                    decisions.pop();
                }
                _ => decisions.push(decisions[0].clone()),
            }
            let trace = Trace {
                scenario: original.scenario.clone(),
                activity: original.activity.clone(),
                decisions,
            };
            assert!(trace.replay().unwrap_err().starts_with("replay diverged"));
        }
    }
}
