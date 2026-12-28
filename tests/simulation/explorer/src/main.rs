mod candidate;
mod explore;
mod replay;
mod scenarios;
mod shrink;

use replay::Trace;
use std::{env, fs, path::Path, process::ExitCode};

const USAGE: &str = "sync-simulation-explorer [--race-edits] [--keep-going] <first-seed> [count] | [--race-edits] --record <seed> <file> | --replay <file> | --from-trace <file>";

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

fn run(args: &[String]) -> Result<ExitCode, String> {
    let (config, args) = match args {
        [option, rest @ ..] if option == "--config-stdin" => {
            let config: sync_simulation_host::Config =
                serde_json::from_reader(std::io::stdin().lock())
                    .map_err(|error| error.to_string())?;
            config.validate().map_err(|e| e.to_string())?;
            (Some(config), rest)
        }
        _ => (None, args),
    };
    let (race_edits, args) = match args {
        [option, rest @ ..] if option == "--race-edits" => (true, rest),
        _ => (false, args),
    };
    match args {
        [option, file] if option == "--from-trace" && !race_edits && config.is_none() => {
            let report = candidate::run(file)?;
            println!(
                "{}",
                serde_json::to_string_pretty(&report).map_err(|e| e.to_string())?
            );
        }
        [option, file] if option == "--replay" && !race_edits && config.is_none() => {
            let bytes = fs::read(file).map_err(|e| e.to_string())?;
            let trace: Trace = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
            let seed = trace.scenario.seed;
            trace.replay()?;
            println!("Replayed seed {seed}");
        }
        [option, seed, file] if option == "--record" => {
            return explore::run(
                range(seed, "1")?,
                race_edits,
                false,
                Some(Path::new(file)),
                config,
            );
        }
        _ => {
            let (keep_going, args) = match args {
                [option, rest @ ..] if option == "--keep-going" => (true, rest),
                _ => (false, args),
            };
            let seeds = match args {
                [seed] => range(seed, "1")?,
                [seed, count] => range(seed, count)?,
                _ => return Err(USAGE.into()),
            };
            return explore::run(seeds, race_edits, keep_going, None, config);
        }
    }
    Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    match run(&env::args().skip(1).collect::<Vec<_>>()) {
        Ok(status) => status,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use replay::record;
    use scenarios::{Action, Scenario};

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
