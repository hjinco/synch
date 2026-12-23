//! Fault recordings contain a catalogue reference and numeric observations.
//! Rebuild the plaintext and a fresh encrypted vault on every attempt.
use super::{Action, Config, Entry, Input, Output, Result, Value, digest, execute, json};
use serde::{Deserialize, Serialize};
use std::{fs::File, io::Write, path::Path};
use sync_simulation_host::{
    Error,
    replay::{capture, reduce_chunks, verify_steps},
};

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) enum Step {
    Setup(super::Setup),
    Action(Action),
    Fired {
        micros: u64,
    },
    ScheduledRetry,
    Restart,
    Verify,
    Control,
    Passed {
        micros: u64,
        files: u64,
        requests: u64,
        commits: u64,
        uploaded: u64,
        downloaded: u64,
        retries: u64,
        attempts: u64,
        accepted: u64,
        duplicate: u64,
        #[serde(rename = "firstRecoveredMicros")]
        first_recovered_micros: Option<u64>,
    },
    Failed {
        fingerprint: String,
    },
}

fn micros(ms: f64) -> u64 {
    (ms * 1000.).round() as u64
}

impl Step {
    pub(super) fn fired(ms: f64) -> Self {
        Self::Fired { micros: micros(ms) }
    }

    fn outcome(result: &Result<Output>) -> Self {
        match result {
            Err(error) => Self::Failed {
                // Never serialize diagnostic text, which can contain paths.
                fingerprint: digest(format!("{error:?}").as_bytes()),
            },
            Ok((sample, _)) => {
                let m = &sample["metrics"];
                Self::Passed {
                    micros: micros(m["virtualMs"].as_f64().unwrap()),
                    files: m["filesApplied"].as_u64().unwrap(),
                    requests: m["httpRequests"].as_u64().unwrap(),
                    commits: m["commitRequests"].as_u64().unwrap(),
                    uploaded: m["uploadedBytes"].as_u64().unwrap(),
                    downloaded: m["downloadedBytes"].as_u64().unwrap(),
                    retries: m["retryCount"].as_u64().unwrap(),
                    attempts: m["commitAttempts"].as_u64().unwrap(),
                    accepted: m["acceptedRevisions"].as_u64().unwrap(),
                    duplicate: m["duplicateBytes"].as_u64().unwrap(),
                    first_recovered_micros: m["firstRecoveredFileMs"].as_f64().map(micros),
                }
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Recording {
    version: u8,
    dataset: String,
    config: Config,
    // Original dataset indices, only present on reduced cases.
    #[serde(skip_serializing_if = "Option::is_none")]
    indices: Option<Vec<usize>>,
    steps: Vec<Step>,
}

fn observe(input: Input, trace: bool) -> (Vec<Step>, Result<Output>) {
    let mut steps = Vec::with_capacity(8);
    let result = capture(|| execute(input, trace, &mut steps));
    steps.push(Step::outcome(&result));
    (steps, result)
}

fn io_error(e: std::io::Error) -> Error {
    Error::Other(format!("Simulation recording: {e}"))
}

pub fn record(input: Input, trace: bool, path: &Path, dataset: &str) -> Result<Output> {
    let config = input.config.clone();
    let mut recording = Recording {
        version: 1,
        dataset: dataset.into(),
        config,
        indices: None,
        steps: vec![],
    };
    if recording.fixture()? != input.entries {
        return Err("Recording requires the canonical dataset".into());
    }
    let (steps, result) = observe(input, trace);
    recording.steps = steps;
    recording.save(path)?;
    result
}

impl Recording {
    fn save(&self, path: &Path) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(self).map_err(|e| e.to_string())?;
        let mut file = File::create_new(path).map_err(io_error)?;
        file.write_all(&bytes).map_err(io_error)?;
        file.write_all(b"\n").map_err(io_error)
    }

    fn fixture(&self) -> Result<Vec<Entry>> {
        if self.version != 1 {
            return Err("Unsupported simulation recording version".into());
        }
        self.config.host.validate()?;
        let workload = self.config.workload;
        self.config
            .fault
            .ok_or("Missing recorded fault")?
            .validate(workload, self.config.remote)?;
        let entries = workload.entries(&self.dataset)?;
        if let Some(indices) = &self.indices {
            let fixed = workload.recipe().changed.unwrap_or_default();
            if indices.is_empty()
                || indices.last().is_some_and(|&n| n >= entries.len())
                || indices.windows(2).any(|p| p[0] >= p[1])
                || !indices.iter().copied().take(fixed).eq(0..fixed)
            {
                return Err("Invalid recorded fixture selection".into());
            }
        }
        Ok(entries)
    }

    fn run(&self, entries: &[Entry], indices: &[usize]) -> Result<(Vec<Step>, Result<Output>)> {
        let input = Input {
            config: self.config.clone(),
            entries: indices.iter().map(|&i| entries[i].clone()).collect(),
        };
        let (steps, result) = observe(input, false);
        // An unavailable API engine can truncate any step. It cannot be
        // evidence for or against reproduction of the original failure.
        match result {
            Err(e @ Error::Worker(_)) => Err(e),
            other => Ok((steps, other)),
        }
    }

    fn reproduce(mut self, reduced: Option<&Path>) -> Result<Value> {
        let entries = self.fixture()?;
        let indices = self
            .indices
            .take()
            .unwrap_or_else(|| (0..entries.len()).collect());
        let (steps, result) = self.run(&entries, &indices)?;
        verify_steps("benchmark step", &self.steps, &steps)?;
        let Some(output) = reduced else {
            return result
                .map(|(sample, _)| sample)
                .map_err(|error| format!("Reproduced benchmark failure: {error}").into());
        };
        let Err(failure) = result else {
            return Err("Cannot reduce a passing benchmark".into());
        };

        // Single edits, renames and offline batches target a fixed prefix.
        // Keep those identities and remove only dispensable fixture actions.
        let original = indices.len();
        let fixed = self.config.workload.recipe().changed.unwrap_or_default();
        let mut removable = indices[fixed..].to_vec();
        let selection = |rest: &[usize]| (0..fixed).chain(rest.iter().copied()).collect::<Vec<_>>();
        let same_failure = |candidate: &[Step], result: &Result<Output>| {
            let same_stage = |a: &Step, b: &Step| {
                matches!((a, b), (Step::Fired { .. }, Step::Fired { .. })) || a == b
            };
            result.as_ref().err() == Some(&failure)
                && steps.len() == candidate.len()
                && steps.iter().zip(candidate).all(|(a, b)| same_stage(a, b))
        };
        reduce_chunks(
            &mut removable,
            |rest| rest,
            |rest| fixed > 0 || !rest.is_empty(),
            |rest| -> Result<bool> {
                let (steps, result) = self.run(&entries, &selection(rest))?;
                Ok(same_failure(&steps, &result))
            },
        )?;
        let indices = selection(&removable);
        let (steps, result) = self.run(&entries, &indices)?;
        if !same_failure(&steps, &result) {
            return Err("Reduced failure did not reproduce".into());
        }
        let retained = indices.len();
        self.steps = steps;
        self.indices = Some(indices);
        self.save(output)?;
        Ok(json!({"originalFiles":original, "retainedFiles":retained, "reproduced":true}))
    }
}

pub fn replay(path: &Path, reduced: Option<&Path>) -> Result<Value> {
    let file = File::open(path).map_err(io_error)?;
    let recording: Recording = serde_json::from_reader(std::io::BufReader::new(file))
        .map_err(|e| format!("Invalid simulation recording: {e}"))?;
    recording.reproduce(reduced)
}

#[test]
fn failure_signatures_distinguish_sources_and_hide_panic_text() {
    let captured: Result<Output> = capture(|| panic!("note/private.md"));
    let step = Step::outcome(&captured);
    assert!(!serde_json::to_string(&step).unwrap().contains("private"));
    assert_ne!(
        Step::outcome(&Err(Error::Http("code".into()))),
        Step::outcome(&Err(Error::Rejected("code".into()))),
    );
}
