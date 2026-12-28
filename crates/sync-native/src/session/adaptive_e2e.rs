//! Only built by tests/harness/clients/build-cli.mjs. Observe the real CLI command through
//! disposal, including its persisted note acknowledgement and restart cursor.
use super::*;
use std::cell::Cell;
use sync_protocol::transport::v3::{Reply, Request};
use sync_resources::memory::{ResourceLimits, ResourceProfile};
use sync_runtime::execution::selection::PullStore;
use sync_vault_store::{Lookup, Tables};

pub(super) async fn open(
    store: Store,
    mut access: Access,
    key: Zeroizing<Vec<u8>>,
    tasks: LocalTasks<Error>,
    engine: Rc<SyncRuntime<Socket, Store>>,
) -> Result<Run> {
    sync_protocol::realtime::test_grace(std::env::var_os("SYNCH_TEST_GRACE").is_some());
    let caps = ResourceLimits {
        bytes: 44 << 20,
        protected_bytes: 8 << 20,
        initial_blocks: 1,
        http_requests: 2,
        ..Default::default()
    };
    let budget = ByteBudget::for_sync(ResourceProfile::Cli, caps, invalid)?;
    budget.enable_metrics();
    access.probe = Some(Probe {
        store: store.clone(),
        budget: budget.clone(),
        hold: std::env::var("SYNCH_TEST_HOLD").ok(),
        held: Cell::default(),
        cancel: std::env::var_os("SYNCH_TEST_CANCEL").is_some(),
        overlap: Cell::default(),
        interrupted: Cell::default(),
        uploads: Cell::default(),
        commits: Cell::default(),
        put_batches: Cell::default(),
        get_batches: Cell::default(),
    });
    Run::start_engine(
        store,
        access,
        key,
        tasks,
        (Default::default(), None),
        budget,
        engine,
    )
    .await
}

// Drop the accepted reply before the runtime can apply it or retry. The
// next CLI invocation must recover from the persisted request alone.
pub(crate) fn interrupt_commit(frame: &serde_json::Value) {
    if frame["type"] == "commit_mutations_committed"
        && std::env::var("SYNCH_TEST_LOSE_COMMIT").as_deref() == Ok("1")
        && frame["results"]
            .as_array()
            .is_some_and(|rows| rows.iter().any(|row| row["status"] == "accepted"))
    {
        eprintln!("Interrupted after accepted commit");
        std::process::exit(86);
    }
}

pub(crate) struct Probe {
    store: Store,
    budget: ByteBudget<Vec<u8>, Error>,
    hold: Option<String>,
    held: Cell<bool>,
    cancel: bool,
    overlap: Cell<bool>,
    interrupted: Cell<bool>,
    uploads: Cell<usize>,
    commits: Cell<usize>,
    put_batches: Cell<usize>,
    get_batches: Cell<usize>,
}

impl Probe {
    pub(crate) fn upload(&self) {
        self.uploads.set(self.uploads.get() + 1);
    }

    // Only the test CLI participates in this parent/child rendezvous.
    pub(crate) fn hold(&self, point: &str) {
        if self.hold.as_deref() != Some(point) || self.held.replace(true) {
            return;
        }
        let cursor = self.store.identity().expect("read paused cursor").2;
        eprintln!("Waiting before {point} at cursor {cursor}");
        let mut line = String::new();
        std::io::stdin().read_line(&mut line).expect("test barrier");
        match line.trim() {
            "resume" => {}
            "restart" => std::process::exit(87),
            _ => panic!("test barrier closed"),
        }
    }

    pub(crate) fn commit(&self) {
        self.hold("commit");
        self.commits.set(self.commits.get() + 1);
    }

    pub(crate) async fn completed(&self, request: &Request, reply: &Reply<Vec<u8>>) -> Result<()> {
        match request.path() {
            "/v1/sync/transfers/batch" => self.put_batches.set(self.put_batches.get() + 1),
            "/v1/sync/roots/batch" => self.get_batches.set(self.get_batches.get() + 1),
            _ => {}
        }
        if matches!(reply, Reply::Ciphertext(_)) {
            self.hold("download");
        }
        if !self.cancel || self.interrupted.get() {
            return Ok(());
        }
        // The only protected payload in this fixture is the note. Require
        // both payload grants to be live together before accepting its ack.
        let usage = self.budget.stages().unwrap().pipeline_usage();
        if usage.bulk > 0 && usage.protected > 0 {
            self.overlap.set(true);
        }
        let block = request
            .headers()
            .get("x-synch-object-kind")
            .is_some_and(|k| k == "block")
            || matches!(reply, Reply::Ciphertext(bytes) if bytes.len() > 1 << 20);
        if block && usage.bulk > 0 && self.overlap.get() {
            let note = self
                .store
                .read(&[Lookup::LocalPath("note.md".into())])
                .await?;
            if note[0]
                .first()
                .is_some_and(|row| row.base_revision == 1 && !row.is_dirty())
            {
                self.interrupted.set(true);
                self.budget.cancel(invalid("Cancelled adaptive transfer"));
            }
        }
        Ok(())
    }
}

impl Run {
    pub(super) async fn report_admission(&self) -> Result<()> {
        let budget = &self.live.budget;
        let stages = self.live.stages.as_ref().unwrap();
        let probe = self.access.probe.as_ref().unwrap();
        // Detached body owners and workers can finish after cancellation.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while !budget.is_idle() {
                tokio::time::sleep(std::time::Duration::from_millis(1)).await;
            }
        })
        .await
        .map_err(|_| invalid("Adaptive budget did not drain"))?;
        // Bind each ID to its fixture name without logging arbitrary vault
        // paths or any payload, digest or key material.
        let upgrade = if std::env::var_os("SYNCH_TEST_GRACE").is_some() {
            let rows = self.store.read(&[Lookup::All]).await?;
            let entries: Vec<_> = rows[0]
                .iter()
                .map(|row| {
                    let path = row.local_path.as_deref().filter(|&p| {
                        matches!(p, "note.md" | "large.png" | "cli.md")
                            && row.base_path.as_deref() == Some(p)
                            && row.remote_path.as_deref() == Some(p)
                    });
                    serde_json::json!({
                        "path": path, "id": row.entry_id, "base": row.base_revision,
                        "remote": row.remote_revision, "v3": row.pending_v3.is_some() || row.base_v3.is_some(),
                        "dirty": row.is_dirty(),
                    })
                })
                .collect();
            Some(
                serde_json::json!({"entries": entries, "markers": self.store.markers().await?.len()}),
            )
        } else {
            None
        };
        // Only the shared synthetic fixtures opt into path-level assertions.
        let mut ids = std::collections::BTreeMap::new();
        if std::env::var("SYNCH_TEST_SHARED").as_deref() == Ok("1") {
            let rows = self.store.read(&[Lookup::All]).await?;
            for row in &rows[0] {
                if let Some(path) = &row.local_path_key
                    && ids.insert(path.clone(), row.entry_id.clone()).is_some()
                {
                    return Err(invalid("Duplicate live local path"));
                }
            }
        }
        let stats = serde_json::json!({
            "ids":ids,
            "upgrade":upgrade,
            "metrics":budget.metrics(), "overlap":probe.overlap.get(), "cancelled":probe.interrupted.get(),
            "uploads":probe.uploads.get(), "commits":probe.commits.get(),
            "putBatches":probe.put_batches.get(), "getBatches":probe.get_batches.get(),
            "cursor":self.store.identity()?.2, "pending":self.store.progress()?.1,
            "closed":stages.generation().is_none() && !self.engine.has_in_flight_sync(),
        });
        println!("Adaptive test {stats}");
        Ok(())
    }
}
