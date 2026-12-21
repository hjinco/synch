#![recursion_limit = "256"]
//! One isolated simulation sample. Standard input describes synthetic files,
//! external conditions and ceilings. Output never includes keys or paths.
mod admission;
mod baseline;
mod clock;
mod device;
mod local;
mod remote;
mod store;
mod vault;
mod workload;

use device::Device;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

type Result<T> = std::result::Result<T, String>;
type Metrics = Rc<RefCell<Counters>>;

fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "kebab-case")]
enum Workload {
    Reopen,
    InitialScan,
    InitialPull,
    InitialPush,
    SinglePush,
    SinglePull,
    Priority,
    Offline,
    Move,
    Resume,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    workload: Workload,
    environment: clock::Environment,
    concurrency: u64,
    readers: u64,
    batch_size: usize,
    #[serde(rename = "memoryMiB")]
    memory_mib: u64,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Counters {
    read_calls: usize,
    read_bytes: usize,
    write_calls: usize,
    written_bytes: usize,
    stat_calls: usize,
    list_pages: usize,
    store_transactions: usize,
    store_rows_written: usize,
    store_reads: usize,
    id_read_calls: usize,
    store_rows_read: usize,
    http_requests: usize,
    page_requests: usize,
    download_requests: usize,
    downloaded_bytes: usize,
    upload_requests: usize,
    uploaded_bytes: usize,
    first_note_commit_ack_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    interrupted_at: Option<usize>,
    #[serde(skip)]
    resumed_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    resume_to_first_file_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    files_scanned: Option<usize>,
    #[serde(skip)]
    transfers: Vec<usize>,
    #[serde(skip)]
    commits: Vec<usize>,
    #[serde(skip)]
    completed: BTreeMap<String, f64>,
    #[serde(skip)]
    notes: Vec<f64>,
    #[serde(skip)]
    edits: BTreeMap<String, f64>,
    #[serde(skip)]
    latencies: Vec<f64>,
    #[serde(skip)]
    waiter: Option<std::task::Waker>,
}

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
