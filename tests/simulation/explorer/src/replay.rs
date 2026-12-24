#[cfg(test)]
mod evidence;
mod execution;
use crate::scenarios::{self, Outcome, Phase, Random, Scenario};
use execution::Execution;
use serde::{Deserialize, Serialize};
use std::{cell::RefCell, rc::Rc};
use sync_simulation_host::replay::events::Recording;

const VERSION: u8 = 3;
fn legacy_version() -> u8 {
    1
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct Decision {
    ready: Vec<u64>,
    selected: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Trace {
    #[serde(default = "legacy_version")]
    version: u8,
    pub scenario: Scenario,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<sync_simulation_harness::Activity>,
    decisions: Vec<Decision>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    execution: Option<Execution>,
}

pub struct Run {
    pub trace: Trace,
    pub result: Result<Outcome, Failure>,
}

impl Run {
    // A dead worker truncates the trace. Comparing it with a recorded
    // execution would hide the IPC failure behind a schedule mismatch.
    pub fn require_worker(self) -> Result<Self, Failure> {
        match self {
            Self {
                result: Err(error), ..
            } if error.worker_failed() => Err(error),
            completed => Ok(completed),
        }
    }
}

// Shrinking must reproduce the same failure in the same phase, even when
// two unrelated errors happen to have the same display text.
#[derive(Debug, PartialEq, Eq)]
pub struct Failure {
    phase: Phase,
    cause: sync_simulation_host::Error,
}

impl Failure {
    #[cfg(test)]
    pub fn worker_error() -> Self {
        Self {
            phase: Phase::Conflict,
            cause: sync_simulation_host::Error::Worker("closed".into()),
        }
    }

    pub fn worker_failed(&self) -> bool {
        matches!(self.cause, sync_simulation_host::Error::Worker(_))
    }
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self.phase {
            Phase::Conflict => (),
            Phase::Offline(workload, tag) => write!(f, "{workload:?} round {tag}: ")?,
            Phase::Timeline => f.write_str("timeline: ")?,
            Phase::ScanSetup => f.write_str("scan setup: ")?,
            Phase::Scan(trial) => write!(f, "scan {trial:?}: ")?,
        }
        write!(f, "{}", self.cause)
    }
}

pub fn record(s: Scenario) -> Run {
    let mut random = Random(s.seed.rotate_left(13));
    run(s, move |ready| ready[random.pick(ready.len())])
}

impl Trace {
    pub fn replay(self) -> Result<Outcome, String> {
        // Never silently downgrade a damaged trace. V1 recorded selections,
        // V2 also recorded host I/O, V3 requires the actual planner commands.
        match (self.version, &self.execution) {
            (1, None) => (),
            (2, Some(execution)) if execution.commands.is_none() => (),
            (2, Some(_)) => return Err("unexpected planner commands in legacy trace".into()),
            (VERSION, Some(execution)) if execution.commands.is_some() => (),
            (VERSION, Some(_)) => return Err("missing planner commands".into()),
            (2 | VERSION, None) => return Err("missing execution evidence".into()),
            (1, Some(_)) => return Err("unexpected execution evidence in legacy trace".into()),
            (other, _) => return Err(format!("unsupported replay version {other}")),
        }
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
        })
        .require_worker()
        .map_err(|error| error.to_string())?;
        sync_simulation_host::replay::verify_steps(
            "I/O choice",
            &self.decisions,
            &run.trace.decisions,
        )?;
        if self.activity != run.trace.activity {
            return Err("replay diverged in device activity".into());
        }
        if let Some(expected) = self.execution {
            expected.verify(
                run.trace
                    .execution
                    .as_ref()
                    .ok_or("missing execution evidence")?,
            )?;
        }
        run.result.map_err(|error| error.to_string())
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
    let recording = Recording::default();
    let mut activity = None;
    let mut phase = Phase::Conflict;
    let result = if s.valid() {
        sync_simulation_host::replay::capture(|| {
            scenarios::execute(&s, &mut activity, &mut phase, &recording, choose)
        })
    } else {
        Err("invalid scenario".into())
    };
    let result = result.map_err(|cause| Failure { phase, cause });
    Run {
        trace: Trace {
            version: VERSION,
            execution: Some(Execution::new(recording.take_execution(), &result)),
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
    use sync_simulation_harness::Fault::*;

    #[test]
    fn all_faults_and_races_converge_and_replay_with_fresh_keys() {
        let mut hits = Vec::new();
        let mut concurrent = 0;
        let mut offline = 0;
        let mut cancelled = 0;
        let faults = [AfterWrite, AfterCommit, NetworkError, WriteError];
        for fault in faults {
            for race in [
                Merge,
                ConcurrentMerge,
                EditDuringDownload,
                RenameFirst,
                EditBeforeRename,
                DeleteFirst,
                EditBeforeDelete,
                Overlap,
            ] {
                let s = (1..=512)
                    .map(|seed| Scenario::generate_with_edits(seed, race == EditDuringDownload))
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
    fn reduction_distinguishes_phases_and_worker_failures_from_identical_messages() {
        let failure = |phase, cause| Failure { phase, cause };
        let worker = failure(
            Phase::Timeline,
            sync_simulation_host::Error::Worker("closed".into()),
        );
        let diagnostic = failure(Phase::Timeline, "Bun IPC: closed".into());
        assert_eq!(worker.to_string(), diagnostic.to_string());
        assert_ne!(worker, diagnostic);
        assert!(worker.worker_failed());
        assert!(!diagnostic.worker_failed());
        assert_ne!(
            diagnostic,
            failure(Phase::Conflict, "Bun IPC: closed".into())
        );
        let scan = |trial| failure(Phase::Scan(trial), "Bun IPC: closed".into());
        let trials = (1..)
            .map(|seed| Scenario::generate_with_edits(seed, true).scans)
            .find(|trials| trials.len() >= 2)
            .unwrap();
        assert_ne!(diagnostic, scan(trials[0]));
        assert_ne!(scan(trials[0]), scan(trials[1]));
    }

    #[test]
    fn only_ipc_failures_interrupt_trace_comparison() {
        let interrupted = |cause| Run {
            trace: Trace {
                version: 1,
                execution: None,
                scenario: Scenario::generate(1),
                activity: None,
                decisions: vec![],
            },
            result: Err(Failure {
                phase: Phase::Conflict,
                cause,
            }),
        };
        let worker = interrupted(sync_simulation_host::Error::Worker("closed".into()));
        assert!(matches!(worker.require_worker(), Err(e) if e.to_string() == "Bun IPC: closed"));
        assert!(
            interrupted("Bun IPC: closed".into())
                .require_worker()
                .is_ok()
        );
    }

    #[test]
    fn recorded_config_survives_replay_and_invalid_rates_are_rejected() {
        let mut s = Scenario::generate(7);
        let mut config: sync_simulation_host::Config = serde_json::from_value(serde_json::json!({
            "environment": {
                "rttMs": 120, "statMs": 0.5, "readMs": 4, "writeMs": 8,
                "diskBytesPerSecond": 41943040,
                "links": [{"afterMs": 0, "upload": 2097152, "download": 10485760}]
            },
            "concurrency": 2, "readers": 2, "batchSize": 4, "memoryMiB": 64
        }))
        .unwrap();
        s.config = Some(config.clone());
        let run = record(s.clone());
        let bytes = serde_json::to_vec(&run.trace).unwrap();
        let trace: Trace = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(trace.scenario.config.as_ref().unwrap().memory_mib, 64);
        assert_eq!(trace.replay().unwrap(), run.result.unwrap());
        config.environment.links[0].upload = 0;
        s.config = Some(config);
        assert_eq!(
            record(s).result.unwrap_err().to_string(),
            "Invalid simulation environment"
        );
    }

    #[test]
    fn changed_activity_invalidates_an_otherwise_identical_replay() {
        let mut run = record(Scenario::generate(1));
        run.trace.activity.as_mut().unwrap().events += 1;
        assert_eq!(
            run.trace.replay().unwrap_err(),
            "replay diverged in device activity"
        );
    }

    #[test]
    fn scan_replay_checks_actual_hits_and_accepts_older_race_traces() {
        let mut scenario = Scenario::generate_with_edits(7, true);
        let mut run = record(scenario.clone());
        let outcome = run.result.unwrap();
        let hits = &run.trace.activity.as_ref().unwrap().scans;
        assert_eq!(hits.len(), scenario.scans.len());
        assert!(hits.iter().all(|s| s.reached.is_some()));
        let bytes = serde_json::to_vec(&run.trace).unwrap();
        let saved: Trace = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(saved.replay().unwrap(), outcome);
        run.trace.activity.as_mut().unwrap().scans[0].reached = None;
        assert_eq!(
            run.trace.replay().unwrap_err(),
            "replay diverged in device activity"
        );

        scenario.scans.clear();
        scenario.rounds.clear();
        let legacy = record(scenario);
        let json = serde_json::to_value(&legacy.trace).unwrap();
        assert!(json["scenario"].get("rounds").is_none());
        for key in ["scenario", "activity"] {
            assert!(json[key].get("scans").is_none());
        }
        let saved: Trace = serde_json::from_value(json).unwrap();
        assert_eq!(saved.replay().unwrap(), legacy.result.unwrap());
    }

    #[test]
    fn same_seed_repeats_choices_and_opposite_schedules_preserve_both_edits() {
        let s = Scenario {
            config: None,
            seed: 1,
            timeline: None,
            scans: Vec::new(),
            rounds: Vec::new(),
            race_edits: false,
            peers: 2,
            fault: AfterCommit,
            actions: Vec::new(),
            race: ConcurrentMerge,
            writers: [0, 1],
        };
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
        assert_eq!(early.files["note.md"], "updated\n\n본문\n".as_bytes());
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
                decisions,
                ..original.clone()
            };
            assert!(trace.replay().unwrap_err().starts_with("replay diverged"));
        }
    }
}
