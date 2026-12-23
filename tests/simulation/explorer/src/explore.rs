//! A local range stops at its first failure. Nightly batches keep exploring
//! after a scenario fails, with one worker retry for the entire batch.
use crate::{
    replay::{Failure, Trace, record},
    scenarios::Scenario,
    shrink::minimize,
};
use std::{
    env, fs,
    io::{self, Write},
    ops::RangeInclusive,
    path::{Path, PathBuf},
    process::ExitCode,
};
use sync_simulation_harness::Activity;

// The caller may start the next batch only if this one finished.
const COMPLETED_WITH_FAILURES: u8 = 3;

enum Attempt {
    Passed(Activity),
    Failed(Failure),
}

struct Group {
    error: Failure,
    seeds: Vec<u32>,
}

fn add_failure(groups: &mut Vec<Group>, error: Failure, seed: u32) {
    if let Some(group) = groups.iter_mut().find(|group| group.error == error) {
        group.seeds.push(seed);
    } else {
        groups.push(Group {
            error,
            seeds: vec![seed],
        });
    }
}

fn save(path: &Path, trace: &Trace) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(trace).map_err(|e| e.to_string())?;
    fs::write(path, bytes).map_err(|e| format!("{}: {e}", path.display()))
}

// Reserve a directory for the pair before writing either trace. A retry
// (including a retry after a worker died) must leave the first attempt intact.
fn reserve(root: &Path, mode: &str, seed: u32) -> io::Result<PathBuf> {
    let parent = root.join(mode);
    fs::create_dir_all(&parent)?;
    let mut dir = parent.join(seed.to_string());
    let mut attempt = 1;
    loop {
        match fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                attempt += 1;
                dir = parent.join(format!("{seed}-{attempt}"));
            }
            Err(e) => return Err(e),
        }
    }
}

fn check(
    scenario: Scenario,
    output: Option<&Path>,
    root: &Path,
    failures: &[Group],
) -> Result<Attempt, String> {
    let seed = scenario.seed;
    let race_edits = scenario.race_edits;
    let run = record(scenario);
    if let Some(path) = output {
        save(path, &run.trace)?;
    }
    let Err(error) = run.result else {
        return run
            .trace
            .activity
            .map(Attempt::Passed)
            .ok_or_else(|| "missing timeline".into());
    };
    let message = error.to_string();
    let command = "cargo run --locked --profile simulation -p sync-simulation-explorer --";
    let flag = if race_edits { " --race-edits" } else { "" };
    let mode = if race_edits { "race-edits" } else { "ordinary" };
    eprintln!("Seed {seed} failed: {message}\nRepeat with {command}{flag} {seed}");
    let dir = reserve(root, mode, seed).map_err(|e| e.to_string())?;
    let file = dir.join("original.json");
    save(&file, &run.trace)?;
    eprintln!("Replay with {command} --replay {}", file.display());
    // Preserve every original, but only shrink the first occurrence of
    // each symptom in a batch. A candidate must match the typed failure.
    if !error.worker_failed() && !failures.iter().any(|group| group.error == error) {
        let rerun = |scenario| {
            record(scenario).require_worker().map_err(|worker| {
                format!(
                    "{message}\nStopped reduction: {worker}\nOriginal trace: {}",
                    file.display()
                )
            })
        };
        let minimized = minimize(run.trace.scenario, |s| {
            rerun(s.clone()).map(|candidate| candidate.result.err().as_ref() == Some(&error))
        })?;
        let reduced = rerun(minimized)?;
        if reduced.result.err().as_ref() == Some(&error) {
            let file = dir.join("reduced.json");
            save(&file, &reduced.trace)?;
            eprintln!("Reduced trace {}", file.display());
        }
    }
    Ok(Attempt::Failed(error))
}

pub fn run(
    seeds: RangeInclusive<u32>,
    race_edits: bool,
    keep_going: bool,
    output: Option<&Path>,
    config: Option<sync_simulation_host::Config>,
) -> Result<ExitCode, String> {
    let root = env::var_os("SYNCH_SIMULATION_OUTPUT")
        .map(PathBuf::from)
        .unwrap_or_else(|| "target/simulation-failures".into());
    // The parent can still account for a partially run batch if the runner
    // itself is killed. Each complete line goes straight to the file.
    let mut progress = env::var_os("SYNCH_SIMULATION_PROGRESS")
        .map(fs::File::create)
        .transpose()
        .map_err(|e| format!("cannot open simulation progress: {e}"))?;
    let mut mark = |state: &str, seed: u32| {
        if let Some(file) = &mut progress {
            file.write_all(format!("{state} {seed}\n").as_bytes())
                .map_err(|e| format!("cannot save simulation progress: {e}"))?;
        }
        Ok::<_, String>(())
    };
    explore(seeds, keep_going, |seed, failures| {
        mark("started", seed)?;
        let mut scenario = if race_edits {
            Scenario::generate_with_edits(seed, true)
        } else {
            Scenario::generate(seed)
        };
        scenario.config = config.clone();
        let attempt = check(scenario, output, &root, failures)?;
        match &attempt {
            Attempt::Passed(_) => mark("passed", seed)?,
            Attempt::Failed(_) => mark("failed", seed)?,
        }
        Ok(attempt)
    })
}

fn explore(
    seeds: RangeInclusive<u32>,
    keep_going: bool,
    mut check: impl FnMut(u32, &[Group]) -> Result<Attempt, String>,
) -> Result<ExitCode, String> {
    println!("V3 seeds {seeds:?} with Bun and SQLite");
    let (mut events, mut concurrent, mut offline, mut cancelled, mut faults) = (0, 0, 0, 0, 0);
    let (mut scans, mut notifications) = (0, 0);
    let mut last_passed = None;
    let mut failures = Vec::new();
    let mut retry_worker = keep_going;
    let mut remaining = seeds.clone();
    let mut stopped = None;
    'range: while let Some(seed) = remaining.next() {
        if (seed - seeds.start()).is_multiple_of(500) {
            println!("Running from seed {seed}");
        }
        loop {
            match check(seed, &failures) {
                Ok(Attempt::Passed(activity)) => {
                    events += activity.events;
                    concurrent += activity.edits_during_sync;
                    offline += activity.offline_edits;
                    cancelled += activity.cancelled;
                    faults += activity.faults.len();
                    for hit in activity.scans {
                        scans += usize::from(hit.reached.is_some());
                        notifications += hit.notifications;
                    }
                    last_passed = Some(seed);
                    break;
                }
                Ok(Attempt::Failed(error)) if error.worker_failed() && retry_worker => {
                    add_failure(&mut failures, error, seed);
                    retry_worker = false;
                    eprintln!("Retrying seed {seed} with a new worker");
                }
                Ok(Attempt::Failed(error)) if keep_going && !error.worker_failed() => {
                    add_failure(&mut failures, error, seed);
                    break;
                }
                Ok(Attempt::Failed(error)) => {
                    stopped = Some((seed, error.to_string()));
                    break 'range;
                }
                Err(message) => {
                    stopped = Some((seed, message));
                    break 'range;
                }
            }
        }
    }
    println!(
        "Timeline: {events} events, {concurrent} edits during sync, {offline} offline edits, {cancelled} cancellations, {faults} injected faults"
    );
    if scans > 0 {
        println!(
            "Reconcile: {scans} scan boundaries reached, {notifications} watcher notifications delivered"
        );
    }
    let last = last_passed.map_or_else(|| "none".to_owned(), |seed| seed.to_string());
    println!("Last passing seed: {last}");
    for Group { error, seeds } in &failures {
        eprintln!("Failure group ({}) {error}: {seeds:?}", seeds.len());
        println!("Failed seeds: {seeds:?}");
    }
    if let Some((seed, message)) = stopped {
        println!("Stopped at seed {seed}");
        if !remaining.is_empty() {
            println!("Unrun seeds: {remaining:?}");
        }
        return Err(message);
    }
    if !failures.is_empty() {
        return Ok(ExitCode::from(COMPLETED_WITH_FAILURES));
    }
    println!("Passed V3 seeds {seeds:?}");
    Ok(ExitCode::SUCCESS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pass() -> Result<Attempt, String> {
        Ok(Attempt::Passed(Activity::default()))
    }

    fn invalid(seed: u32, race_edits: bool) -> Scenario {
        let mut scenario = Scenario::generate_with_edits(seed, race_edits);
        scenario.peers = 0;
        scenario
    }

    #[test]
    fn consecutive_failures_keep_their_originals_and_do_not_skip_the_tail() {
        // Invalid scenarios reproduce a deterministic non-worker failure.
        let root = env::temp_dir().join(format!("synch-trace-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        for (race_edits, mode) in [
            (false, "ordinary"),
            (true, "race-edits"),
            (false, "ordinary"),
        ] {
            let mut visited = vec![];
            let status = explore(1..=4, true, |seed, groups| {
                visited.push(seed);
                if seed == 4 {
                    assert_eq!(groups.len(), 1);
                    assert_eq!(groups[0].seeds, [2, 3]);
                }
                if seed == 2 || seed == 3 {
                    check(invalid(seed, race_edits), None, &root, groups)
                } else {
                    pass()
                }
            });
            assert_eq!(status, Ok(ExitCode::from(3)));
            assert_eq!(visited, [1, 2, 3, 4]);
            for name in ["2/original.json", "2/reduced.json", "3/original.json"] {
                let bytes = fs::read(root.join(mode).join(name)).unwrap();
                let trace: Trace = serde_json::from_slice(&bytes).unwrap();
                assert_eq!(trace.scenario.race_edits, race_edits);
                assert_eq!(trace.replay().unwrap_err(), "invalid scenario");
            }
            assert!(!root.join(mode).join("3/reduced.json").exists());
        }
        for name in ["original.json", "reduced.json"] {
            assert!(root.join("ordinary/2-2").join(name).is_file());
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn the_last_seed_can_fail_without_wrapping_or_turning_the_batch_green() {
        let mut visited = vec![];
        let result = explore(u32::MAX - 1..=u32::MAX, true, |seed, _| {
            visited.push(seed);
            if seed == u32::MAX {
                Ok(Attempt::Failed(
                    record(invalid(seed, false)).result.unwrap_err(),
                ))
            } else {
                pass()
            }
        });
        assert_eq!(visited, [u32::MAX - 1, u32::MAX]);
        assert_eq!(result, Ok(ExitCode::from(3)));
    }

    #[test]
    fn a_dead_worker_gets_one_retry_and_a_recovery_still_fails_the_batch() {
        for recovers in [false, true] {
            let mut visited = vec![];
            let result = explore(1..=3, true, |seed, _| {
                visited.push(seed);
                if seed == 2 && (!recovers || visited.len() == 2) {
                    Ok(Attempt::Failed(Failure::worker_error()))
                } else {
                    pass()
                }
            });
            if recovers {
                assert_eq!(visited, [1, 2, 2, 3]);
                assert_eq!(result, Ok(ExitCode::from(3)));
            } else {
                assert_eq!(visited, [1, 2, 2]);
                assert!(result.unwrap_err().contains("Bun IPC"));
            }
        }
    }

    #[test]
    fn local_failures_and_trace_io_errors_stop_immediately() {
        for keep_going in [false, true] {
            let mut visited = vec![];
            let result = explore(1..=3, keep_going, |seed, _| {
                visited.push(seed);
                if keep_going {
                    Err("cannot write trace".into())
                } else {
                    Ok(Attempt::Failed(
                        record(invalid(seed, false)).result.unwrap_err(),
                    ))
                }
            });
            assert_eq!(visited, [1]);
            assert!(result.is_err());
        }
    }
}
