//! V3 test driver. A single timeline owns the order of all peer I/O.
//! Fresh vault keys, encrypted bodies and nonces never enter the event stream.
mod boundaries;
pub use boundaries::{Transfer, TransferEdit, UploadStage};
use sync_simulation_host::control::Boundary;
#[cfg(test)]
mod captures;
#[cfg(test)]
mod completion_order;
#[cfg(test)]
mod delayed_rename;
mod events;
mod faults;
mod history;
pub use history::Selection;
mod legacy;
mod local_snapshot;
pub use local_snapshot::LocalSnapshot;
mod scan_race;
pub use scan_race::{ScanActivity, ScanEdit, ScanEnd, ScanStage, Watcher};
pub use sync_simulation_host::Fault;
#[cfg(test)]
mod occupied_move;
#[cfg(test)]
mod receipts;
#[cfg(test)]
mod replacement;
mod replicas;
#[cfg(test)]
mod retirement;
#[cfg(test)]
mod scans;
#[cfg(test)]
mod server_state;
mod timeline;
use futures_util::future::try_join_all;
use std::collections::BTreeMap;
#[cfg(test)]
use std::rc::Rc;
use sync_runtime::local::events::Change;
pub use sync_simulation_host::control::{LegacyFile, Request};
use sync_simulation_host::replay::events::Recording;
use sync_simulation_host::{
    Config, Device, Environment, Error, Link, RemoteKind, Result, Simulation, control::Clock,
};
use sync_vault_io::Writer;
pub use timeline::{Activity, Event, Step};

pub struct World {
    clock: Clock,
    simulation: Simulation,
    devices: Vec<Device>,
}

impl World {
    pub fn new(peers: usize, choose: impl FnMut(&[u64]) -> u64 + 'static) -> Result<Self> {
        Self::with_rules(peers, choose, Default::default())
    }

    fn with_rules(
        peers: usize,
        choose: impl FnMut(&[u64]) -> u64 + 'static,
        file_rules: sync_runtime::rules::FileRules,
    ) -> Result<Self> {
        Self::with_config(peers, choose, Self::defaults(file_rules))
    }

    fn defaults(file_rules: sync_runtime::rules::FileRules) -> Config {
        Config {
            environment: Environment {
                rtt_ms: 1.,
                stat_ms: 1.,
                read_ms: 1.,
                write_ms: 1.,
                disk_bytes_per_second: 1_000_000,
                links: vec![Link {
                    after_ms: 0,
                    upload: 1_000_000,
                    download: 1_000_000,
                    ..Default::default()
                }],
                ..Default::default()
            },
            concurrency: 4,
            readers: 2,
            batch_size: 4,
            memory_mib: 128,
            file_rules,
        }
    }

    /// Preserve the explorer's choice of ready I/O even with a user profile.
    pub fn with_config(
        peers: usize,
        choose: impl FnMut(&[u64]) -> u64 + 'static,
        config: Config,
    ) -> Result<Self> {
        Self::controlled(peers, choose, Some(config), None)
    }

    /// Attach the recorder before the first peer opens its session. Each
    /// world owns a clock, while the explorer owns the run's entire stream.
    pub fn controlled(
        peers: usize,
        choose: impl FnMut(&[u64]) -> u64 + 'static,
        config: Option<Config>,
        recording: Option<Recording>,
    ) -> Result<Self> {
        let config = config.unwrap_or_else(|| Self::defaults(Default::default()));
        if peers == 0 {
            return Err("a scenario needs at least one peer".into());
        }
        let simulation = Simulation::new(config, RemoteKind::Api)?;
        let clock = simulation.controlled_clock(choose);
        if let Some(log) = recording {
            clock.record_execution(log, peers);
        }
        let mut world = Self {
            clock,
            simulation,
            devices: Vec::with_capacity(peers),
        };
        for _ in 0..peers {
            world.join()?;
        }
        Ok(world)
    }

    /// Run the shared two-device scenario on the explorer's controlled clock.
    pub fn initial_edit(&self, dataset: &str) -> Result<usize> {
        let [source, client] = self.devices.as_slice() else {
            return Err("Initial edit requires exactly two devices".into());
        };
        let entries = sync_simulation_host::scenario::Workload::InitialEdit.entries(dataset)?;
        let scenario = sync_simulation_host::scenario::InitialEdit::seed(source, &entries)?;
        let target = self.clock.run(scenario.measure(client, &entries))?;
        scenario.verify(client, &entries, target)?;
        for peer in &self.devices {
            sync_simulation_host::admission::checked(peer)?;
        }
        Ok(target)
    }

    pub fn join(&mut self) -> Result<usize> {
        let index = self.devices.len();
        let device = self.simulation.join()?;
        device.budget.enable_metrics();
        self.devices.push(device);
        Ok(index)
    }

    pub fn write(&self, peer: usize, path: &str, bytes: impl Into<Vec<u8>>) -> Result<()> {
        self.clock
            .run(self.observe_write(peer, path, bytes.into()))
            .map(drop)
    }

    pub async fn observe_write(&self, peer: usize, path: &str, bytes: Vec<u8>) -> Result<bool> {
        let d = self.devices.get(peer).ok_or("unknown writer")?;
        let (change, unchanged) = match d.vault.files.borrow().get(path) {
            Some(file) => (Change::Modify, file.bytes.as_ref() == &bytes),
            None => (Change::Create, false),
        };
        d.vault.put(path, bytes);
        let result = d.observe_change(path, change).await;
        // A repeated save can refresh the file stat without queuing a revision.
        // A suppressed watcher also reports IgnoredEdit, but misses that refresh.
        if unchanged && result == Err(Error::IgnoredEdit) {
            let file = d.vault.file(path)?;
            if let Some(row) = d.store.local_state(path).and_then(|s| s.local)
                && row.cached_hash(path, file.stat())
                    == Some(&sync_simulation_host::digest(&file.bytes))
            {
                return Ok(false);
            }
        }
        result
    }

    pub fn rename(&self, peer: usize, from: &str, to: &str) -> Result<()> {
        let d = &self.devices[peer];
        self.clock.run(async {
            d.vault.rename(from, to).await?;
            let result = d.observe_rename(from, to).await;
            // A draft moved onto a pending deletion can remain indexed at
            // its original name until the scan. Moving it back is a no-op.
            if result == Err(Error::IgnoredEdit)
                && !d.store.tracked(from)
                && let Some(state) = d.store.local_state(to)
                && state.base.revision == 0
                && let (Some(row), Some(edit)) = (state.local, state.dirty)
            {
                let file = d.vault.file(to)?;
                let hash = sync_simulation_host::digest(&file.bytes);
                if row.cached_hash(to, file.stat()) == Some(&hash)
                    && edit.hash.as_ref() == Some(&hash)
                {
                    return Ok(());
                }
            }
            result.map(drop)
        })
    }

    pub fn delete(&self, peer: usize, path: &str) -> Result<()> {
        let d = &self.devices[peer];
        self.clock.run(async {
            d.vault.remove(path).await?;
            d.observe(path, Change::Delete).await
        })
    }

    pub fn reopen(&mut self, peer: usize) -> Result<()> {
        self.reopen_with(peer, None)
    }

    /// Start with a saved folder selection before any scan or transfer.
    /// An empty list includes previously excluded folders again.
    pub fn reopen_excluding(&mut self, peer: usize, folders: &[&str]) -> Result<()> {
        let mut config = self.devices.get(peer).ok_or("unknown peer")?.config.clone();
        config.file_rules.excluded_folders = folders.iter().map(|s| s.to_string()).collect();
        self.reopen_with(peer, Some(&config))
    }

    fn reopen_with(&mut self, peer: usize, config: Option<&Config>) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        sync_simulation_host::admission::checked(device)?;
        self.devices[peer] = self
            .simulation
            .restart_with_config(device, config.unwrap_or(&device.config))?;
        self.devices[peer].invalidate_file_rules();
        self.devices[peer].budget.enable_metrics();
        Ok(())
    }

    pub fn scan(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].scan()).map(drop)
    }

    pub fn scan_without_lookup(&self, peer: usize) -> Result<()> {
        self.clock
            .run(self.devices[peer].scan_with_lookup(false))
            .map(drop)
    }

    pub fn push(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].sync(true))
    }

    pub fn pull(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].sync(false))
    }

    pub fn push_all(&self) -> Result<()> {
        self.drain_all(true)
    }

    pub fn pull_all(&self) -> Result<()> {
        self.drain_all(false)
    }

    fn drain_all(&self, upload: bool) -> Result<()> {
        self.clock
            .run(try_join_all(self.devices.iter().map(|d| d.sync(upload))))
            .map(drop)
    }

    pub fn retry(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].retry_transfer())
    }

    pub fn files(&self, peer: usize) -> BTreeMap<String, Vec<u8>> {
        self.devices[peer]
            .vault
            .files
            .borrow()
            .iter()
            .map(|(name, file)| (name.clone(), file.bytes.as_ref().clone()))
            .collect()
    }

    pub fn cursor(&self) -> u64 {
        self.simulation.cursor()
    }

    pub fn cursors_aligned(&self) -> bool {
        let remote = self.cursor();
        self.devices
            .iter()
            .all(|d| d.store.cursor_value() == remote)
    }

    pub fn stale_rejections(&self) -> usize {
        self.simulation.stale_rejections()
    }

    /// Server cursor, upload requests and commit replies across V3 devices.
    /// Legacy fixture commits advance only the cursor. A lost reply is not
    /// counted, and a rejected commit still produces a reply.
    pub fn writes(&self) -> (u64, usize, usize) {
        let mut uploads = 0;
        let mut commits = 0;
        for d in &self.devices {
            let stats = d.stats().borrow();
            uploads += stats.upload_requests;
            commits += stats.commits.len();
        }
        (self.cursor(), uploads, commits)
    }

    pub fn verify_store(&self, peer: usize) -> Result<BTreeMap<String, String>> {
        let device = &self.devices[peer];
        let files = device.vault.files.borrow();
        let hashes = files
            .iter()
            .map(|(path, file)| (path.clone(), sync_simulation_host::digest(&file.bytes)))
            .collect();
        device.verify_synced(&hashes)?;
        sync_simulation_host::admission::checked(device)?;
        Ok(device.store.identities())
    }
}

trait DeviceDriver {
    async fn observe_rename(&self, from: &str, to: &str) -> Result<bool>;
    async fn sync(&self, upload: bool) -> Result<()>;
    async fn retry_transfer(&self) -> Result<()>;
    async fn run_transfer(&self, request: Request) -> Result<()>;
}

impl DeviceDriver for Device {
    async fn observe_rename(&self, from: &str, to: &str) -> Result<bool> {
        self.observe_change(
            to,
            Change::Rename {
                old_path: from.into(),
                from_included: true,
                has_file: true,
            },
        )
        .await
    }

    async fn sync(&self, upload: bool) -> Result<()> {
        self.run_transfer(if upload { Request::Push } else { Request::Pull })
            .await
    }

    async fn retry_transfer(&self) -> Result<()> {
        self.run_transfer(Request::Retry).await
    }

    // A newer commit can retire a root between listing and GET. Permit
    // the scheduler's retry only with evidence of a newer remote version,
    // and never twice at the same stalled cursor pair.
    async fn run_transfer(&self, mut request: Request) -> Result<()> {
        let mut last_retry = None;
        loop {
            match self.transfer(request).await {
                Err(e) if e.retired_reference() => {
                    let remote = self.remote_cursor();
                    let local = self.store.cursor_value();
                    if local >= remote || last_retry.is_some_and(|p| (remote, local) <= p) {
                        return Err(e);
                    }
                    last_retry = Some((remote, local));
                    request = Request::Retry;
                }
                other => return other,
            }
        }
    }
}

#[test]
fn initial_edit_matches_the_shared_recipe_under_opposite_schedules() -> Result<()> {
    for reverse in [true, false] {
        let world = World::new(2, move |ready| {
            if reverse {
                *ready.last().unwrap()
            } else {
                ready[0]
            }
        })?;
        let target = world.initial_edit("notes-10")?;
        assert_eq!(world.cursor(), 11);
        assert_eq!(world.files(0), world.files(1));
        let entry =
            &sync_simulation_host::scenario::Workload::InitialEdit.entries("notes-10")?[target];
        assert_eq!(world.files(0)[&entry.path], entry.bytes(true));
        assert!(world.cursors_aligned());
    }
    Ok(())
}
