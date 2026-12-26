#![recursion_limit = "256"]
//! Shared in-memory V3 host for benchmark workloads and correctness tests.
#[cfg(feature = "correctness")]
pub mod control;
#[cfg(feature = "api")]
mod server;
pub use clock::{
    BodyTraffic, DiskModel, Environment, Link, MemoryModel, MemoryStats, ServerModel, ServerStats,
};
pub use device::Device;
pub use remote::RemoteKind;
pub use session::Request;
pub use simulation::Simulation;
pub mod admission;
mod baseline;
mod clock;
mod device;
mod error;
mod fault;
pub use fault::Fault;
pub mod replay;
pub mod scenario;
pub mod trace;
pub use error::Error;
pub use sync_runtime::local::events::Unresolved;
mod local;
mod remote;
mod session;
mod simulation;
mod store;
mod vault;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

pub type Result<T> = std::result::Result<T, Error>;
type Metrics = Rc<RefCell<Counters>>;

pub fn digest(data: &[u8]) -> String {
    format!("{:x}", Sha256::digest(data))
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub environment: clock::Environment,
    pub concurrency: u64,
    pub readers: u64,
    pub batch_size: usize,
    #[serde(rename = "memoryMiB")]
    pub memory_mib: u64,
    #[serde(skip)]
    pub file_rules: sync_rules::FileRules,
}

impl Config {
    pub fn validate(&self) -> Result<()> {
        if !(1..=32).contains(&self.concurrency)
            || !(1..=256).contains(&self.batch_size)
            || !(1..=64).contains(&self.readers)
            || !(32..=1024).contains(&self.memory_mib)
        {
            return Err("Invalid simulation limits".into());
        }
        self.environment.validate()
    }
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counters {
    /// Explicit copies between the simulated vault and owned client buffers.
    pub vault_copy_bytes: usize,
    pub read_calls: usize,
    pub read_bytes: usize,
    pub write_calls: usize,
    pub written_bytes: usize,
    pub stat_calls: usize,
    pub list_pages: usize,
    pub store_transactions: usize,
    pub store_rows_written: usize,
    pub store_reads: usize,
    pub id_read_calls: usize,
    pub store_rows_read: usize,
    pub http_requests: usize,
    pub page_requests: usize,
    pub download_requests: usize,
    pub downloaded_bytes: usize,
    pub upload_requests: usize,
    pub uploaded_bytes: usize,
    #[serde(skip)]
    recovery_start: Option<f64>,
    #[serde(skip)]
    pub first_recovered_file_ms: Option<f64>,
    #[serde(skip)]
    pub files_before_recovery: usize,
    #[serde(skip)]
    pub retry_count: u32,
    pub first_note_commit_ack_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupted_at: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub foreground_at: Option<usize>,
    #[serde(skip)]
    first_note: Option<String>,
    #[serde(skip)]
    pub resumed_at: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_to_first_file_ms: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files_scanned: Option<usize>,
    #[serde(skip)]
    pub transfers: Vec<usize>,
    #[serde(skip)]
    pub commits: Vec<usize>,
    #[serde(skip)]
    pub commit_attempts: u64,
    #[serde(skip)]
    pub track_creates: bool,
    #[serde(skip)]
    pub completed: BTreeMap<String, f64>,
    #[serde(skip)]
    pub notes: Vec<f64>,
    #[serde(skip)]
    pub edits: BTreeMap<String, f64>,
    #[serde(skip)]
    pub latencies: Vec<f64>,
    #[serde(skip)]
    pub waiter: Option<std::task::Waker>,
}

impl Counters {
    pub fn begin_recovery(&mut self, fired_at: f64) {
        self.recovery_start = Some(fired_at);
        self.files_before_recovery = self.completed.len();
    }

    fn complete(&mut self, path: &str, now: f64) {
        let std::collections::btree_map::Entry::Vacant(entry) =
            self.completed.entry(path.to_owned())
        else {
            return;
        };
        entry.insert(now);
        if let Some(start) = self.recovery_start {
            self.first_recovered_file_ms.get_or_insert(now - start);
        }
        if path.ends_with(".md") {
            self.first_note.get_or_insert_with(|| path.into());
            self.notes.push(now);
        }
        if let Some(start) = self.edits.remove(path) {
            self.latencies.push(now - start);
        }
        if let Some(waker) = self.waiter.take() {
            waker.wake();
        }
    }
}
