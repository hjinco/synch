//! V3 test driver. A single timeline owns the order of all peer I/O.
//! Fresh vault keys, encrypted bodies and nonces never enter the event stream.
mod boundaries;
pub(crate) use boundaries::Boundary;
pub use boundaries::{Transfer, TransferEdit, UploadStage};
#[cfg(test)]
mod captures;
#[cfg(test)]
mod delayed_rename;
mod events;
mod faults;
pub use faults::Fault;
pub(crate) use faults::Faults;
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
pub use crate::session::Request;
use crate::{
    Config, Device, Error, Result,
    clock::{Clock, Environment, Link},
    remote::Remote,
};
use futures_util::future::try_join_all;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};
use sync_platform::{Crypto, native_crypto::MappedCrypto};
use sync_runtime::local::events::Change;
use sync_vault_io::Writer;
pub use timeline::{Activity, Event, Step};
use zeroize::Zeroizing;

type Selector = Box<dyn FnMut(&[u64]) -> u64>;

struct Control {
    choose: RefCell<Selector>,
    remaining: Cell<usize>,
}

#[derive(Clone)]
pub(crate) struct Controller(Rc<Control>);

impl Controller {
    pub fn choose(&self, jobs: &[u64]) -> u64 {
        (self.0.choose.borrow_mut())(jobs)
    }

    pub fn poll(&self) {
        self.0.remaining.update(|steps| {
            steps
                .checked_sub(1)
                .expect("simulation poll limit exceeded")
        });
    }
}

pub struct World {
    clock: Clock,
    config: Config,
    devices: Vec<Device>,
    key: Zeroizing<Vec<u8>>,
    remote: Rc<RefCell<Remote>>,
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
        if peers == 0 {
            return Err("a scenario needs at least one peer".into());
        }
        let mut key = Zeroizing::new(vec![0; 32]);
        MappedCrypto::default().random(&mut key)?;

        let config = Config {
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
                }],
            },
            concurrency: 4,
            readers: 2,
            batch_size: 4,
            memory_mib: 128,
            file_rules,
        };
        let clock = Clock::new(&config.environment);
        let control = Controller(Rc::new(Control {
            choose: RefCell::new(Box::new(choose)),
            remaining: Cell::new(100_000),
        }));
        clock.control(control);
        let remote = Rc::new(RefCell::new(Remote::simulation(clock.clone())?));
        let mut world = Self {
            clock,
            config,
            devices: Vec::with_capacity(peers),
            key,
            remote,
        };
        for _ in 0..peers {
            world.join()?;
        }
        Ok(world)
    }

    pub fn join(&mut self) -> Result<usize> {
        let index = self.devices.len();
        let device = Device::on_clock(
            &self.config,
            self.remote.clone(),
            &self.key,
            (index as u64 + 1) << 32,
            self.clock.peer(),
        )?;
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
                && row.cached_hash(path, file.stat()) == Some(&crate::digest(&file.bytes))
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
            d.observe_rename(from, to).await.map(drop)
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
        crate::admission::checked(device)?;
        self.devices[peer] =
            device.restart_with_config(&self.key, config.unwrap_or(&device.config))?;
        self.devices[peer].session.engine.invalidate_file_rules();
        self.devices[peer].budget.enable_metrics();
        Ok(())
    }

    pub fn scan(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].scan()).map(drop)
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
        self.remote.borrow().cursor
    }

    pub fn cursors_aligned(&self) -> bool {
        let remote = self.cursor();
        self.devices
            .iter()
            .all(|d| d.store.cursor_value() == remote)
    }

    pub fn stale_rejections(&self) -> usize {
        self.remote.borrow().stale_rejections
    }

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
            .map(|(path, file)| (path.clone(), crate::digest(&file.bytes)))
            .collect();
        device.store.verify(&hashes, self.cursor())?;
        device
            .store
            .verify_heads(&self.remote.borrow().heads()?, &files)?;
        crate::admission::checked(device)?;
        Ok(device.store.identities())
    }
}

impl Device {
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
                    let remote = self.remote.borrow().cursor;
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
