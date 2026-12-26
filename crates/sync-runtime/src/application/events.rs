//! Commands from file watchers, socket callbacks and the public session API.
//! Keep the scheduler and the connection generation paired with their runtime.
use super::{SessionHost, SyncRuntime, TransferHost};
use crate::{
    SessionStore,
    history::History,
    local::events::EventGate,
    operations::{FileHost, Operations, Runtime},
    scheduler::connection::{Change, Listener, ListenerHost, ListenerState, Socket},
};

/// Capture before awaiting credentials. A late handshake must never install
/// listeners for a newer connection, even if it uses the same store.
pub struct Handshake<T, A> {
    store: T,
    watch: crate::scheduler::StoreWatch,
    pub signal: A,
    epoch: u64,
}

impl<T: SessionStore, A> Handshake<T, A> {
    pub async fn cursor(&self) -> Result<u64, T::Error> {
        self.store.cursor().await
    }
    pub fn listener<H: ListenerHost>(&self, run: H, vault: H::Vault) -> Listener<H> {
        Listener::Auto {
            run,
            epoch: self.epoch,
            store: self.watch.clone(),
            vault,
        }
    }
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn handshake<A>(&self, signal: impl FnOnce() -> A) -> Result<Handshake<T, A>, S::Error> {
        Ok(Handshake {
            store: self.store().ok_or_else(T::missing)?,
            watch: self.core.scheduler.watch_store(),
            epoch: self.links.epoch(),
            signal: signal(),
        })
    }
    pub fn listener_state(&self) -> ListenerState<'_, S> {
        ListenerState {
            connections: &self.links,
            scheduler: &self.core.scheduler,
        }
    }
    pub fn subscription(
        &self,
        host: &impl SessionHost<S>,
        change: Change<S::Selection>,
    ) -> Result<(), S::Error> {
        self.links.change(host, change)
    }
    pub fn history(&self, invalid: fn(&str) -> S::Error) -> History<S::Error> {
        History::new(self.core.scheduler.watch_store(), invalid)
    }
    pub fn active(&self) -> bool {
        self.core.scheduler.active()
    }
    pub fn disposed(&self) -> bool {
        self.core.scheduler.disposed()
    }
    pub fn check_open(&self) -> Result<(), &'static str> {
        self.core.check_open()
    }
    pub fn invalidate_file_rules(&self) {
        self.core.invalidate()
    }
    pub fn scan_pending(&self) -> bool {
        !self.core.scanned()
    }
    /// A queued watcher can defer a possible move without allocating an ID.
    #[cfg(feature = "test-support")]
    pub fn awaiting_scan(&self, path: &str, hash: &str) -> bool {
        self.coordinator()
            .is_some_and(|state| state.awaiting_scan(path, hash))
    }
    pub fn event_gate(&self) -> &EventGate {
        &self.core.event_gate
    }
    pub fn local_changed(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.notify_local(host)
    }
    pub fn note_edited(&self, host: &impl SessionHost<S>, elapsed_ms: f64) -> Result<(), S::Error> {
        self.core.scheduler.notify_after(host, elapsed_ms)
    }
    pub fn scheduled(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.scheduled(host)
    }
    pub async fn connected(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.connected(host).await
    }
    pub async fn request_pull(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.request_pull(host).await
    }
    /// Isolate one direction for transfer benchmarks and fault injection.
    /// End-to-end scenarios enter through the normal application commands.
    #[cfg(feature = "test-support")]
    pub async fn schedule_transfer(
        &self,
        host: &impl SessionHost<S>,
        upload: bool,
    ) -> Result<(), S::Error> {
        use crate::scheduler::Work;
        self.start(host).await?;
        let scheduler = &self.core.scheduler;
        scheduler
            .schedule
            .borrow_mut()
            .queue(if upload { Work::Push } else { Work::Pull });
        scheduler.run_scheduled(host).await
    }

    pub async fn wait_for_transfers(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.wait_sync(host).await
    }
    pub async fn transfer_now(&self, host: &impl SessionHost<S>) -> Result<bool, S::Error> {
        self.core.scheduler.sync_now(host).await
    }
}

/// A session already owns its operation state. Only path resolution depends
/// on the platform. Standalone file operations can implement FileHost directly.
#[allow(async_fn_in_trait)]
pub trait SessionFiles:
    TransferHost + Runtime<Error = <Self as crate::scheduler::connection::Host>::Error> + Clone
{
    /// A host can exclude paths whose physical resolution is unsafe, even
    /// when the configured file rules would otherwise admit them.
    async fn storage_excluded(&self, _path: &str) -> Result<bool, <Self as Runtime>::Error> {
        Ok(false)
    }
    type Resolver;
    fn resolver(&self) -> Option<Self::Resolver>;
    async fn resolve(
        resolver: Self::Resolver,
        path: &str,
    ) -> Result<String, <Self as Runtime>::Error>;
}
impl<H: SessionFiles> FileHost for H {
    type Resolver = H::Resolver;
    fn operations(&self) -> &Operations {
        &self.runtime().core
    }
    fn resolver(&self) -> Option<Self::Resolver> {
        SessionFiles::resolver(self)
    }
    async fn resolve(
        resolver: Self::Resolver,
        path: &str,
    ) -> Result<String, <Self as Runtime>::Error> {
        H::resolve(resolver, path).await
    }
}
