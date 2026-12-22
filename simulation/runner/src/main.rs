mod replay;
mod scenarios;
mod shrink;

use replay::{Trace, record};
use scenarios::Scenario;
use shrink::minimize;
use std::{env, fs, io, path::Path, process::ExitCode};

const USAGE: &str = "sync-simulation-runner [--race-edits] <first-seed> [count] | [--race-edits] --record <seed> <file> | --replay <file> | --case <name|all>";

fn range(first: &str, count: &str) -> Result<std::ops::RangeInclusive<u32>, String> {
    let parse = |value: &str| {
        value
            .parse::<u32>()
            .ok()
            .filter(|&v| v != 0)
            .ok_or_else(|| "expected a positive 32-bit integer".to_string())
    };
    let first = parse(first)?;
    let last = first
        .checked_add(parse(count)? - 1)
        .ok_or("seed range overflow")?;
    Ok(first..=last)
}

fn save(path: &Path, trace: &Trace) -> io::Result<()> {
    fs::write(path, serde_json::to_vec_pretty(trace)?)
}

fn check(
    seed: u32,
    output: Option<&Path>,
    race_edits: bool,
) -> Result<sync_simulation_host::harness::Activity, String> {
    let run = record(if race_edits {
        Scenario::generate_with_edits(seed, true)
    } else {
        Scenario::generate(seed)
    });
    if let Some(path) = output {
        save(path, &run.trace).map_err(|e| e.to_string())?;
    }
    let Err(error) = run.result else {
        return run.trace.activity.ok_or_else(|| "missing timeline".into());
    };
    let message = error.to_string();
    eprintln!("Seed {seed} failed: {message}\n{:?}", run.trace.scenario);
    let command = "cargo run --locked --profile simulation -p sync-simulation-runner --";
    let mode = if race_edits { " --race-edits" } else { "" };
    eprintln!("Repeat seed with {command}{mode} {seed}");
    let dir = env::var_os("SYNCH_SIMULATION_OUTPUT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| "target/simulation-failures".into());
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file = dir.join(format!("{seed}.json"));
    save(&file, &run.trace).map_err(|e| e.to_string())?;
    eprintln!("Recorded {}", file.display());
    eprintln!("Replay downloaded trace with {command} --replay {seed}.json");
    // Repeating a stalled worker can consume the entire CI deadline.
    if error.worker_failed() {
        return Err(message);
    }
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
        let file = dir.join(format!("{seed}-reduced.json"));
        save(&file, &reduced.trace).map_err(|e| e.to_string())?;
        eprintln!("Reduced trace {}", file.display());
    }
    Err(message)
}

fn run(args: &[String]) -> Result<(), String> {
    let (race_edits, args) = match args {
        [option, rest @ ..] if option == "--race-edits" => (true, rest),
        _ => (false, args),
    };
    let seeds = match args {
        [option, name] if option == "--case" && !race_edits => return scenarios::shared::run(name),
        [option, file] if option == "--replay" && !race_edits => {
            let bytes = fs::read(file).map_err(|e| e.to_string())?;
            let trace: Trace = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            let seed = trace.scenario.seed;
            trace.replay()?;
            println!("Replayed seed {seed}");
            return Ok(());
        }
        [option, seed, file] if option == "--record" => {
            return check(
                *range(seed, "1")?.start(),
                Some(Path::new(file)),
                race_edits,
            )
            .map(drop);
        }
        [seed] => range(seed, "1")?,
        [seed, count] => range(seed, count)?,
        _ => return Err(USAGE.into()),
    };
    println!("V3 seeds {seeds:?} with Bun and SQLite");
    let (mut events, mut concurrent, mut offline, mut cancelled, mut faults) = (0, 0, 0, 0, 0);
    for (i, seed) in seeds.clone().enumerate() {
        if i % 500 == 0 {
            println!("Running from seed {seed}");
        }
        let activity = check(seed, None, race_edits)?;
        events += activity.events;
        concurrent += activity.edits_during_sync;
        offline += activity.offline_edits;
        cancelled += activity.cancelled;
        faults += activity.faults.len();
    }
    println!(
        "Timeline: {events} events, {concurrent} edits during sync, {offline} offline edits, {cancelled} cancellations, {faults} injected faults"
    );
    println!("Passed V3 seeds {seeds:?}");
    Ok(())
}

fn main() -> ExitCode {
    match run(&env::args().skip(1).collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use scenarios::Action;

    #[test]
    fn seed_range_is_nonzero_and_never_wraps() {
        assert_eq!(range("42", "2").unwrap(), 42..=43);
        assert_eq!(range("4294967295", "1").unwrap(), u32::MAX..=u32::MAX);
        for (seed, count) in [("0", "2"), ("3", "0"), ("-1", "1"), ("4294967295", "2")] {
            assert!(range(seed, count).is_err());
        }
    }

    #[test]
    fn replay_validates_indexes_and_local_preconditions_before_execution() {
        let s = Scenario::generate(9);
        assert!(s.valid());
        for invalid in [
            Scenario {
                seed: 0,
                ..s.clone()
            },
            Scenario {
                peers: 5,
                ..s.clone()
            },
            Scenario {
                writers: [1, 1],
                ..s.clone()
            },
            Scenario {
                writers: [0, s.peers],
                ..s.clone()
            },
            Scenario {
                actions: vec![(s.peers, Action::Push)],
                ..s.clone()
            },
            Scenario {
                actions: vec![(1, Action::Rename)],
                ..s.clone()
            },
            Scenario {
                actions: vec![(0, Action::Pull); 33],
                ..s.clone()
            },
        ] {
            assert_eq!(
                record(invalid).result.unwrap_err().to_string(),
                "invalid scenario"
            );
        }
    }
}
