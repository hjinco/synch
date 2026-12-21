mod workload;

fn main() -> std::process::ExitCode {
    let run = || {
        let input = serde_json::from_reader(std::io::stdin().lock()).map_err(|e| e.to_string())?;
        workload::run(input)
    };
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
