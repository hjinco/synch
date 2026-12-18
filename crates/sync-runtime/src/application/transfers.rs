//! The session chooses the HTTP route. ContentReader independently selects
//! the decoder and authenticates the reference, including for legacy data.
mod v2;
pub use v2::UploadContent;

use super::{LiveSession, SyncRuntime};
use crate::{
    SessionStore,
    operations::{FileHost, FileOperation},
    realtime::{ReadSource, SyncProtocol},
    scheduler::{
        StoreWatch,
        connection::{Abort, Socket},
    },
    transport::DownloadRequest,
};
use std::rc::Rc;
use sync_resources::transfer::{Driver, Host};

type Check<E> = Box<dyn Fn() -> Result<(), E>>;

#[derive(Clone)]
pub struct Downloads<D: Host> {
    driver: Driver<D>,
    check: Rc<dyn Fn() -> Result<(), D::Error>>,
}

impl<S: Socket + 'static, A: Abort, D: Host<Error = S::Error>, B> LiveSession<S, A, D, B> {
    pub fn pull_downloads<H: FileHost<Error = S::Error> + 'static>(
        &self,
        socket: &S,
        policy: FileOperation<H>,
    ) -> Result<Downloads<D>, S::Error> {
        socket.require_protocol(SyncProtocol::V2)?;
        let socket = socket.clone();
        Ok(Downloads {
            driver: self.transfers.clone(),
            check: Rc::new(move || {
                policy.check("pull")?;
                socket.require_protocol(SyncProtocol::V2)
            }),
        })
    }
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    /// Preview and config reads can run while automatic sync is stopped.
    /// A short-lived history socket can close after listing the revision.
    /// Keep its negotiated protocol and the original store watch for the GET.
    pub fn auxiliary_downloads<D: Host<Error = S::Error>>(
        &self,
        driver: &Driver<D>,
        store: StoreWatch,
        source: ReadSource,
    ) -> Result<Downloads<D>, S::Error> {
        store.check(T::changed)?;
        let protocol = match source {
            ReadSource::Session(protocol) => protocol,
            ReadSource::Standalone => match self.links.session() {
                Some(socket) => socket.negotiated()?.protocol,
                None if crate::realtime::RELEASE_ROLLOUT.is_none() => SyncProtocol::V2,
                None => return Err(S::protocol_error()),
            },
        };
        if protocol != SyncProtocol::V2 {
            return Err(S::protocol_error());
        }
        Ok(Downloads {
            driver: driver.clone(),
            check: Rc::new(move || store.check(T::changed)),
        })
    }
}

impl<D: Host> Downloads<D> {
    pub async fn download<B: sync_platform::Bytes + 'static>(
        &self,
        vault: &str,
        id: &str,
        log: D::Log,
        fetch: impl AsyncFnOnce(DownloadRequest, Check<D::Error>) -> Result<B, D::Error> + 'static,
    ) -> Result<B, D::Error> {
        let request = DownloadRequest::V2Blob {
            vault: vault.into(),
            id: id.into(),
        };
        let check = self.check.clone();
        self.driver
            .download(log, async move {
                // Recheck after waiting in the queue and again on each HTTP
                // attempt, including retries after credential renewal.
                check()?;
                fetch(request, Box::new(move || check())).await
            })
            .await
    }
}
