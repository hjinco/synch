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
            vault,
        }
    }
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn handshake<A>(&self, signal: impl FnOnce() -> A) -> Result<Handshake<T, A>, S::Error> {
        Ok(Handshake {
            store: self.store().ok_or_else(T::missing)?,
            signal: signal(),
            epoch: self.links.epoch(),
        })
    }
    pub async fn newly_included<R: FileHost<Error = S::Error>>(
        &self,
        host: &R,
        check: impl AsyncFnOnce(T, crate::operations::FileOperation<R>) -> Result<bool, S::Error>,
    ) -> Result<bool, S::Error> {
        self.core
            .newly_included(host, async || {
                let Some(store) = self.store() else {
                    return Ok(false);
                };
                let policy = crate::operations::FileOperation::new(host, store.deferred());
                check(store, policy).await
            })
            .await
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
    pub fn event_gate(&self) -> &EventGate {
        &self.core.event_gate
    }
    pub fn local_changed(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core.scheduler.notify_local(host)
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
