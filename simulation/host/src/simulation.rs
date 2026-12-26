//! One encrypted vault per run. Peers share time and the remote, but each
//! has its own store, file index, identifier range and fault boundaries.
use crate::{Config, Device, RemoteKind, Result, clock::Clock, remote::Remote};
use std::{
    cell::{Cell, RefCell},
    rc::Rc,
};
use sync_platform::{Crypto, native_crypto::MappedCrypto};
use zeroize::Zeroizing;

pub struct Simulation {
    config: Config,
    key: Zeroizing<Vec<u8>>,
    peers: Cell<u64>,
    pub(crate) clock: Clock,
    pub(crate) remote: Rc<RefCell<Remote>>,
}

impl Simulation {
    pub fn new(config: Config, kind: RemoteKind) -> Result<Self> {
        config.validate()?;
        let mut key = Zeroizing::new(vec![0; 32]);
        MappedCrypto::default().random(&mut key)?;
        let clock = Clock::new(&config.environment);
        let remote = Rc::new(RefCell::new(Remote::open(kind, &clock)?));
        Ok(Self {
            config,
            key,
            peers: Cell::new(0),
            clock,
            remote,
        })
    }

    /// Authoritative sequence, independent of client acknowledgements.
    pub fn cursor(&self) -> u64 {
        self.remote.borrow().cursor
    }

    pub fn remote_kind(&self) -> RemoteKind {
        #[cfg(feature = "api")]
        if self.remote.borrow().engine.is_some() {
            return RemoteKind::Api;
        }
        RemoteKind::Memory
    }

    pub fn join(&self) -> Result<Device> {
        self.join_with_budget(None)
    }

    /// Run two sessions concurrently against the same device limits. The
    /// caller retains the owner for the duration of the measurement.
    pub fn join_shared(&self, owner: &Device) -> Result<Device> {
        self.check_peer(owner)?;
        self.join_with_budget(Some(owner))
    }

    fn join_with_budget(&self, shared: Option<&Device>) -> Result<Device> {
        let peer = self.peers.get() + 1;
        let device = Device::on_clock(
            &self.config,
            self.remote.clone(),
            &self.key,
            peer << 32,
            self.clock.peer(peer),
            shared,
        )?;
        #[cfg(feature = "correctness")]
        device.clock.event(crate::replay::events::Event::Joined);
        self.peers.set(peer);
        Ok(device)
    }

    fn check_peer(&self, device: &Device) -> Result<()> {
        if !Rc::ptr_eq(&self.remote, &device.remote) {
            return Err("Device belongs to a different simulation".into());
        }
        Ok(())
    }

    pub fn restart(&self, device: &Device) -> Result<Device> {
        self.restart_with_config(device, &device.config)
    }

    pub fn restart_with_config(&self, device: &Device, config: &Config) -> Result<Device> {
        self.check_peer(device)?;
        let next = device.restart_with_config(&self.key, config)?;
        #[cfg(feature = "correctness")]
        next.clock.event(crate::replay::events::Event::Restarted);
        Ok(next)
    }

    /// Copy a clean checkpoint into a fresh peer. Only immutable file
    /// buffers are shared. Indexes, sessions and budgets stay independent.
    pub fn replica(&self, source: &Device) -> Result<Device> {
        self.check_peer(source)?;
        let replica = self.join()?;
        replica.vault.copy_from(&source.vault);
        replica.store.copy_from(&source.store);
        Ok(replica)
    }
}
