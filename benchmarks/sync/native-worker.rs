#![recursion_limit = "256"]

//! One release-mode native client per sample. The parent owns fixtures and verification.
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::{HashMap, HashSet},
    io::{self, BufRead, Write},
    path::PathBuf,
    rc::Rc,
    time::Instant,
};
use sync_native::{
    Error, Executor, LocalTasks, Result,
    access::Access,
    app_data::AppData,
    session::{Run, SessionObserver},
    store::Store,
};
// Comparisons use this same worker on revisions predating the store crate.
#[cfg(synch_legacy_file_status)]
use sync_diagnostics::files::FileStatus;
#[cfg(synch_legacy_store)]
use sync_runtime::store as sync_vault_store;
#[cfg(not(any(synch_legacy_runtime, synch_legacy_file_status)))]
use sync_runtime::transfer::events::FileStatus;
#[cfg(synch_legacy_runtime)]
use sync_runtime::{
    FileStatus, memory::AdmissionMetrics, operations::queue_scan, realtime::Policy,
    rules::FileRules,
};
use sync_vault_store::{self as store, Op, Tables};
use zeroize::Zeroizing;
#[cfg(not(synch_legacy_runtime))]
use {
    sync_protocol::realtime::Policy, sync_resources::memory::AdmissionMetrics,
    sync_rules::FileRules, sync_runtime::session::queue_scan,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Metrics {
    total_ms: f64,
    scan_ms: f64,
    files_applied: usize,
    first_note_applied_ms: Option<f64>,
    note_applied_p95_ms: Option<f64>,
    first_commit_ack_ms: Option<f64>,
    first_note_commit_ack_ms: Option<f64>,
    #[serde(flatten)]
    admission: AdmissionMetrics,
}

#[derive(Default)]
struct Observations {
    started: Cell<Option<Instant>>,
    policy: Cell<Option<Policy>>,
    remote_cursor: Cell<u64>,
    files: RefCell<HashSet<String>>,
    notes: RefCell<HashSet<String>>,
    first_note: Cell<Option<f64>>,
    note_times: RefCell<Vec<f64>>,
    first_ack: Cell<Option<f64>>,
    first_note_ack: Cell<Option<f64>>,
    failed: Cell<bool>,
}

fn millis(start: Instant) -> f64 {
    start.elapsed().as_secs_f64() * 1000.
}
impl SessionObserver for Observations {
    fn defer(&self) -> bool {
        self.started.get().is_none()
    }
    fn connected(&self, policy: Policy, cursor: u64) {
        self.policy.set(Some(policy));
        self.remote_cursor.set(cursor);
    }
    fn file(&self, path: &str, status: FileStatus<'_>) {
        match (self.started.get(), status) {
            (Some(start), FileStatus::FileSyncCompleted { .. }) => {
                if self.files.borrow_mut().insert(path.into()) && path.ends_with(".md") {
                    let elapsed = millis(start);
                    self.note_times.borrow_mut().push(elapsed);
                    if self.first_note.get().is_none() {
                        self.first_note.set(Some(elapsed));
                    }
                }
            }
            (_, FileStatus::FileSyncStarted) => (),
            _ => self.failed.set(true),
        }
    }
    fn accepted(&self, id: &str, cursor: u64) {
        self.remote_cursor.set(self.remote_cursor.get().max(cursor));
        if let Some(start) = self.started.get() {
            if self.first_ack.get().is_none() {
                self.first_ack.set(Some(millis(start)));
            }
            if self.first_note_ack.get().is_none() && self.notes.borrow().contains(id) {
                self.first_note_ack.set(Some(millis(start)));
            }
        } else {
            self.failed.set(true);
        }
    }
    fn conflict(&self) {
        self.failed.set(true);
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    Init {
        directory: PathBuf,
        local_work: Option<String>,
        base_url: String,
        vault_id: String,
        token: Zeroizing<String>,
        key: Zeroizing<Vec<u8>>,
    },
    Queue {
        paths: Vec<String>,
    },
    Measure {
        // Historical scenarios do not have a shared action list.
        actions: Option<Vec<String>>,
    },
    Verify {
        target_cursor: u64,
    },
    Close,
}

struct Device {
    run: Run,
    store: Store,
    observations: Rc<Observations>,
    scan_ms: f64,
}

fn invalid(message: &str) -> Error {
    Error::Local(message.into())
}

impl Device {
    async fn queue(&mut self, paths: Vec<String>) -> Result<()> {
        let start = Instant::now();
        queue_scan(self.run.clone())?.await?;
        self.scan_ms = millis(start);
        let rows = self
            .store
            .read(
                &store::Query::Pending {
                    limit: None,
                    exclude: vec![],
                }
                .lookups(),
            )
            .await?;
        let mut by_path: HashMap<_, _> = rows
            .into_iter()
            .flatten()
            .filter_map(|r| Some((r.local_path.clone()?, r.pending()?)))
            .collect();
        if paths.len() != by_path.len() {
            return Err(invalid("Pending count mismatch"));
        }
        for (index, path) in paths.iter().enumerate() {
            let row = by_path
                .remove(path)
                .ok_or_else(|| invalid("Missing queued path"))?;
            if path.ends_with(".md") {
                self.observations
                    .notes
                    .borrow_mut()
                    .insert(row.entry_id.clone());
            }
            let mut mutation: store::Mutation = serde_json::from_value(json!(row))?;
            mutation.created_at = (index + 1) as f64;
            store::run(
                &self.store,
                Op::MarkDirty {
                    mutation,
                    require_base_blob: false,
                },
            )
            .await?;
        }
        Ok(())
    }
    fn cursor(&self) -> Result<u64> {
        let cursor = self.store.identity()?.2;
        let expected = self.observations.remote_cursor.get();
        if expected != cursor || self.store.progress()?.1 || self.run.engine.has_in_flight_sync() {
            return Err(invalid(&format!(
                "Native sync did not drain at cursor {cursor} (expected {expected})"
            )));
        }
        self.run.check_errors()?;
        if self.observations.failed.get() {
            return Err(invalid("Unexpected native sync event"));
        }
        Ok(cursor)
    }
    async fn measure(&self) -> Result<Value> {
        let o = &self.observations;
        self.run.enable_admission_metrics();
        let start = Instant::now();
        o.started.set(Some(start));
        if !self.run.engine.transfer_now(&self.run).await? {
            return Err(invalid("Incomplete native sync"));
        }
        self.run.engine.drain(&self.run).await?;
        let cursor = self.cursor()?;
        let total = millis(start);
        o.started.set(None);
        let notes = o.note_times.borrow();
        let rank = (notes.len() * 95).div_ceil(100);
        let metrics = Metrics {
            note_applied_p95_ms: rank.checked_sub(1).map(|i| notes[i]),
            total_ms: total,
            scan_ms: self.scan_ms,
            files_applied: o.files.borrow().len(),
            first_note_applied_ms: o.first_note.get(),
            first_commit_ack_ms: o.first_ack.get(),
            first_note_commit_ack_ms: o.first_note_ack.get(),
            admission: self
                .run
                .admission_metrics()
                .ok_or_else(|| invalid("Missing admission metrics"))?,
        };
        Ok(json!({"cursor": cursor, "metrics": metrics}))
    }
}

async fn handle(
    device: &mut Option<Device>,
    tasks: &LocalTasks<Error>,
    command: Command,
) -> Result<Value> {
    if let Command::Init {
        directory,
        local_work,
        base_url,
        vault_id,
        token,
        key,
    } = command
    {
        let data = AppData::at(&directory.with_file_name("native-state"))?;
        let (replica, store) = data.connect(&directory, &base_url, &vault_id)?;
        let access = Access::new(base_url, vault_id, replica.id().to_string(), token)?
            .with_cli_version(env!("CARGO_PKG_VERSION"));
        let observations = Rc::new(Observations::default());
        let rules = FileRules {
            include_other_files: true,
            ..Default::default()
        };
        let run = if let Some(mode) = local_work {
            if mode != "read-ahead" {
                return Err(invalid("Unexpected local workload"));
            }
            #[cfg(not(synch_local_tuning))]
            return Err(invalid("Local tuning unavailable"));
            #[cfg(synch_local_tuning)]
            {
                use sync_resources::memory::{ByteBudget, LocalTuning};
                // Only the profile type name differs on older adaptive checkouts.
                #[cfg(synch_legacy_profile)]
                use sync_resources::memory::FixedProfile as ResourceProfile;
                #[cfg(not(synch_legacy_profile))]
                use sync_resources::memory::ResourceProfile;
                let budget = ByteBudget::adaptive(
                    ResourceProfile::Cli,
                    None,
                    Default::default(),
                    Default::default(),
                    invalid,
                )?;
                budget.set_local_tuning(LocalTuning {
                    read_ahead: true,
                    ..Default::default()
                })?;
                budget.enable_metrics();
                Run::open_with_budget(
                    store.clone(),
                    access,
                    key,
                    tasks.clone(),
                    rules,
                    Some(observations.clone()),
                    budget,
                )
                .await?
            }
        } else {
            Run::open_with_options(
                store.clone(),
                access,
                key,
                tasks.clone(),
                rules,
                Some(observations.clone()),
            )
            .await?
        };
        if !run.engine.start(&run).await? {
            return Err(invalid("Could not start native session"));
        }
        let policy = observations
            .policy
            .get()
            .ok_or_else(|| invalid("Missing handshake"))?;
        *device = Some(Device {
            run,
            store,
            observations,
            scan_ms: 0.,
        });
        return Ok(json!({"policy":policy}));
    }
    if let Command::Close = command {
        if let Some(device) = device.take() {
            // Skip the flush on both the bool and DrainMode runtime APIs.
            device.run.dispose(Default::default()).await?;
        }
        return Ok(Value::Null);
    }
    let device = device
        .as_mut()
        .ok_or_else(|| invalid("Worker is not initialized"))?;
    match command {
        Command::Queue { paths } => device.queue(paths).await?,
        Command::Measure { actions } => {
            if let Some(actions) = actions
                && !matches!(actions.as_slice(), [action] if action == "push" || action == "pull")
            {
                return Err(invalid("Unsupported native benchmark actions"));
            }
            return device.measure().await;
        }
        Command::Verify { target_cursor } => {
            if device.cursor()? != target_cursor {
                return Err(invalid("Final state mismatch"));
            }
        }
        _ => unreachable!(),
    }
    Ok(Value::Null)
}

#[derive(Deserialize)]
struct Request {
    id: u64,
    command: Command,
}

fn main() -> Result<()> {
    let reactor = tokio::runtime::Runtime::new()?;
    let _entered = reactor.enter();
    let mut executor = Executor::default();
    let tasks = executor.tasks(Error::closed, Error::congested);
    let mut device = None;
    for line in io::stdin().lock().lines() {
        let Request { id, command } = serde_json::from_str(&line?)?;
        let close = matches!(command, Command::Close);
        let reply = match executor.run(handle(&mut device, &tasks, command)) {
            Ok(value) => json!({"id":id,"value":value}),
            Err(e) => json!({"id":id,"error":e.to_string()}),
        };
        writeln!(io::stdout().lock(), "{reply}")?;
        if close {
            break;
        }
    }
    Ok(())
}
