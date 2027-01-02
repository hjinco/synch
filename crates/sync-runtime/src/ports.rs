//! Platform capabilities used by both protocol adapters.
use crate::{
    SessionStore, SyncRuntime,
    driver::connection::Host,
    runtime::activity,
    session::{FileHost, RulesHost, ScanHost, SessionState},
};
use std::rc::Rc;

#[allow(async_fn_in_trait)]
pub trait TransferHost: Host {
    type Store: SessionStore<Error = Self::Error>;
    type Files<'a>: ScanHost<Error = Self::Error, FileStore = Self::Store>
    where
        Self: 'a;
    fn runtime(&self) -> &Rc<SyncRuntime<Self::Socket, Self::Store>>;
    fn files(&self) -> Self::Files<'_>;
    fn progress(&self) -> &impl activity::Host<Self::Store, Error = Self::Error>;
    fn scheduled_transfer(
        &self,
        _socket: &Self::Socket,
        _kind: activity::Kind,
    ) -> Result<(), Self::Error> {
        Ok(())
    }
    async fn quota_exceeded(&self) -> Result<(), Self::Error>;
    fn stale_revision(&self) -> Self::Error;
}

/// A session already owns its operation state. Only path resolution depends
/// on the platform. Standalone file operations can implement FileHost directly.
#[allow(async_fn_in_trait)]
pub trait SessionFiles:
    TransferHost + RulesHost<Error = <Self as crate::driver::connection::Host>::Error> + Clone
{
    /// A host can exclude paths whose physical resolution is unsafe, even
    /// when the configured file rules would otherwise admit them.
    async fn storage_excluded(&self, _path: &str) -> Result<bool, <Self as RulesHost>::Error> {
        Ok(false)
    }
    type Resolver;
    fn resolver(&self) -> Option<Self::Resolver>;
    async fn resolve(
        resolver: Self::Resolver,
        path: &str,
    ) -> Result<String, <Self as RulesHost>::Error>;
}
impl<H: SessionFiles> FileHost for H {
    type Resolver = H::Resolver;
    fn session_state(&self) -> &SessionState {
        &self.runtime().session
    }
    fn resolver(&self) -> Option<Self::Resolver> {
        SessionFiles::resolver(self)
    }
    async fn resolve(
        resolver: Self::Resolver,
        path: &str,
    ) -> Result<String, <Self as RulesHost>::Error> {
        H::resolve(resolver, path).await
    }
}
