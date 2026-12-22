//! V3 test driver. A single timeline owns the order of all peer I/O.
//! Fresh vault keys, encrypted bodies and nonces never enter the event stream.
#[cfg(test)]
mod boundaries;
#[cfg(test)]
pub(crate) use boundaries::Boundary;
#[cfg(test)]
mod captures;
#[cfg(test)]
mod delayed_rename;
#[cfg(test)]
mod interrupted_moves;
#[cfg(test)]
mod occupied_move;
#[cfg(test)]
mod path_reuse;
#[cfg(test)]
mod receipts;
#[cfg(test)]
mod recovery;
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
use crate::{
    Config, Device, Error, Result,
    clock::{Clock, Environment, Link},
    remote::Remote,
};
use futures_util::future::try_join_all;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    future::{pending, poll_fn},
    rc::Rc,
    task::Poll,
};
use sync_platform::{Crypto, native_crypto::MappedCrypto};
use sync_runtime::{application::blocks::benchmark::Request, local::events::Change};
use sync_vault_io::Writer;
pub use timeline::{Activity, Event, Step};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Fault {
    AfterWrite,
    AfterCommit,
    NetworkError,
    WriteError,
}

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

#[derive(Default)]
pub(crate) struct Faults {
    #[cfg(test)]
    pause_at: Cell<Option<Boundary>>,
    armed: Cell<Option<(Fault, u8)>>,
    triggered: Cell<Option<Fault>>,
}

impl Faults {
    pub async fn hit(&self, point: Fault) -> Result<()> {
        let Some((fault, skip)) = self.armed.get() else {
            return Ok(());
        };
        if point != fault {
            return Ok(());
        }
        if skip > 0 {
            self.armed.set(Some((point, skip - 1)));
            return Ok(());
        }
        self.armed.take();
        self.triggered.set(Some(point));
        match point {
            Fault::AfterCommit | Fault::AfterWrite => pending().await,
            Fault::NetworkError | Fault::WriteError => Err(Error::Injected(fault)),
        }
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
        let d = &self.devices[peer];
        let change = if d.vault.files.borrow().contains_key(path) {
            Change::Modify
        } else {
            Change::Create
        };
        d.vault.put(path, bytes.into());
        self.clock.run(d.observe(path, change))
    }

    pub fn rename(&self, peer: usize, from: &str, to: &str) -> Result<()> {
        let d = &self.devices[peer];
        self.clock.run(async {
            d.vault.rename(from, to).await?;
            d.observe(
                to,
                Change::Rename {
                    old_path: from.into(),
                    from_included: true,
                    has_file: true,
                },
            )
            .await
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
        crate::admission::checked(&self.devices[peer])?;
        self.devices[peer] = self.devices[peer].restart(&self.key)?;
        self.devices[peer].session.invalidate();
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

    pub fn interrupt(&mut self, peer: usize, fault: Fault) -> Result<()> {
        let request = match fault {
            Fault::AfterCommit => Request::Push,
            Fault::AfterWrite | Fault::NetworkError | Fault::WriteError => Request::Pull,
        };
        self.interrupt_transfer(peer, fault, request)
    }

    pub fn retry(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].retry_transfer())
    }

    fn interrupt_transfer(&mut self, peer: usize, fault: Fault, request: Request) -> Result<()> {
        let control = &self.devices[peer].clock.1;
        control.triggered.take();
        control.armed.set(Some((fault, 0)));
        let result = self.clock.run(async {
            let mut work = std::pin::pin!(self.devices[peer].transfer(request));
            poll_fn(|cx| {
                let poll = work.as_mut().poll(cx);
                if control.triggered.get().is_some()
                    && poll.is_pending()
                    && matches!(fault, Fault::AfterWrite | Fault::AfterCommit)
                {
                    // Drop the whole session operation at the durable boundary.
                    Poll::Ready(Ok(()))
                } else {
                    poll
                }
            })
            .await
        });
        control.armed.take();
        if control.triggered.take().is_none() {
            result?;
            return Err(format!("missed fault {fault:?}").into());
        }
        match fault {
            Fault::AfterWrite | Fault::AfterCommit => {
                result?;
                self.reopen(peer)
            }
            _ => match result {
                Err(Error::Injected(actual)) if actual == fault => Ok(()),
                Err(error) => Err(error),
                Ok(()) => Err(format!("operation ignored {fault:?}").into()),
            },
        }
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
