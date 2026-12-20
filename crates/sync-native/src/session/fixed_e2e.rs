//! Only built by tests/sync-e2e/fixed. Observe the real CLI command through
//! disposal, including its persisted note acknowledgement and restart cursor.
use super::*;
use std::cell::Cell;
use sync_resources::memory::{FixedProfile, ResourceLimits};
use sync_runtime::application::pull::PullStore;
use sync_runtime::store::{Lookup, Tables};
use sync_runtime::transport::v3::{Reply, Request};

pub(super) async fn open(
    store: Store,
    mut access: Access,
    key: Zeroizing<Vec<u8>>,
    tasks: LocalTasks<Error>,
) -> Result<Run> {
    sync_runtime::realtime::fixed_grace(std::env::var_os("SYNCH_TEST_GRACE").is_some());
    let caps = ResourceLimits {
        bytes: 44 << 20,
        protected_bytes: 8 << 20,
        initial_blocks: 1,
        http_requests: 2,
        ..Default::default()
    };
    let budget = ByteBudget::fixed(FixedProfile::Cli, None, caps, Default::default(), invalid)?;
    budget.enable_metrics();
    access.probe = Some(Probe {
        store: store.clone(),
        budget: budget.clone(),
        cancel: std::env::var_os("SYNCH_TEST_CANCEL").is_some(),
        overlap: Cell::default(),
        interrupted: Cell::default(),
        uploads: Cell::default(),
        commits: Cell::default(),
    });
    Run::open_with_budget(store, access, key, tasks, Default::default(), None, budget).await
}

pub(crate) struct Probe {
    store: Store,
    budget: ByteBudget<Vec<u8>, Error>,
    cancel: bool,
    overlap: Cell<bool>,
    interrupted: Cell<bool>,
    uploads: Cell<usize>,
    commits: Cell<usize>,
}

impl Probe {
    pub(crate) fn upload(&self) {
        self.uploads.set(self.uploads.get() + 1);
    }

    pub(crate) fn commit(&self) {
        self.commits.set(self.commits.get() + 1);
    }

    pub(crate) async fn completed(&self, request: &Request, reply: &Reply<Vec<u8>>) -> Result<()> {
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
                .is_some_and(|row| row.base_revision == 1 && !row.dirty)
            {
                self.interrupted.set(true);
                self.budget.cancel(invalid("Cancelled fixed transfer"));
            }
        }
        Ok(())
    }
}

impl Run {
    pub(super) async fn report_fixed(&self) -> Result<()> {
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
        .map_err(|_| invalid("Fixed budget did not drain"))?;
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
                        "dirty": row.dirty || row.has_pending(),
                    })
                })
                .collect();
            Some(
                serde_json::json!({"entries": entries, "markers": self.store.markers().await?.len()}),
            )
        } else {
            None
        };
        let stats = serde_json::json!({
            "upgrade":upgrade,
            "metrics":budget.metrics(), "overlap":probe.overlap.get(), "cancelled":probe.interrupted.get(),
            "uploads":probe.uploads.get(), "commits":probe.commits.get(),
            "cursor":self.store.identity()?.2, "pending":self.store.progress()?.1,
            "closed":stages.generation().is_none() && !self.engine.has_in_flight_sync(),
        });
        println!("Fixed test {stats}");
        Ok(())
    }
}
