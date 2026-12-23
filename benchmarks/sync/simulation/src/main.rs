mod trace;
mod workload;

use std::{env, path::Path};
use sync_simulation_host::Result;
use workload::replay;

fn run() -> Result<serde_json::Value> {
    let args: Vec<_> = env::args().skip(1).collect();
    let mut options = args.as_slice();
    match options {
        [cmd, path] if cmd == "--replay" => return replay::replay(Path::new(path), None),
        [cmd, path, flag, output] if cmd == "--reduce" && flag == "--output" => {
            return replay::replay(Path::new(path), Some(Path::new(output)));
        }
        _ => {}
    }
    let mut output = None;
    if let [flag, path, rest @ ..] = options
        && flag == "--trace"
    {
        output = Some(path);
        options = rest;
    }
    let input = serde_json::from_reader(std::io::stdin().lock()).map_err(|e| e.to_string())?;
    let (mut sample, trace) = match options {
        [] => workload::run_instrumented(input, output.is_some())?,
        [cmd, path, dataset] if cmd == "--record" => {
            replay::record(input, output.is_some(), Path::new(path), dataset)?
        }
        _ => return Err("Invalid simulation options".into()),
    };
    if let (Some(path), Some(trace)) = (output, trace) {
        let file = std::fs::File::create_new(path).map_err(|e| e.to_string())?;
        sample["trace"] =
            trace::export(std::io::BufWriter::new(file), &trace).map_err(|e| e.to_string())?;
    }
    Ok(sample)
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(sample) => {
            println!("{sample}");
            std::process::ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("{error}");
            std::process::ExitCode::FAILURE
        }
    }
}
