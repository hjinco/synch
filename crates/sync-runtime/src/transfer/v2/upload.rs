//! Only a legacy upload can supply evidence for a whole-file commit.
use super::Check;
use crate::{
    driver::connection::{Abort, Socket},
    session::{FileHost, FileOperation, LiveSession},
};
use std::rc::Rc;
use sync_platform::Bytes;
use sync_protocol::realtime::SyncProtocol;
use sync_protocol::transport::v2::{self, UploadFailure, Uploaded};
use sync_resources::memory::CiphertextCache as RetryCache;
use sync_resources::transfer::{Driver, Host};

type Admit<E> = Rc<dyn Fn(&str) -> Result<(), E>>;

#[derive(Clone)]
pub struct UploadContent<D: Host, B> {
    pub cache: Rc<RetryCache<B, D::Error>>,
    driver: Driver<D>,
    vault: String,
    admit: Admit<D::Error>,
}

impl<S: Socket<Error: 'static> + 'static, A: Abort, D: Host<Error = S::Error>, B: Bytes + Clone>
    LiveSession<S, A, D, B>
{
    pub fn upload_content<H: FileHost<Error = S::Error> + 'static>(
        &self,
        socket: &S,
        vault: String,
        policy: FileOperation<H>,
    ) -> Result<UploadContent<D, B>, S::Error> {
        socket.require_protocol(SyncProtocol::V2)?;
        let socket = socket.clone();
        Ok(UploadContent {
            cache: self.retry_cache()?,
            driver: self.transfers.clone(),
            vault,
            admit: Rc::new(move |path| {
                policy.upload(path)?;
                socket.require_protocol(SyncProtocol::V2)
            }),
        })
    }
}

impl<D: Host, B: Bytes + 'static> UploadContent<D, B> {
    /// Pass an owned buffer handle so queueing never requires a byte copy.
    pub async fn upload(
        &self,
        id: &str,
        path: &str,
        bytes: B,
        log: D::Log,
        send: impl AsyncFnOnce(
            String,
            String,
            B,
            Check<D::Error>,
        ) -> Result<(), UploadFailure<D::Error>>
        + 'static,
    ) -> Result<Uploaded, D::Error> {
        let admit = self.admit.clone();
        let (vault, id, path) = (self.vault.clone(), id.to_owned(), path.to_owned());
        let size = bytes.len();
        self.driver
            .upload(log, async move {
                // Reject stale work before the host acquires credentials, then
                // check again before each PUT, including after a token refresh.
                admit(&path)?;
                let response = send(vault, id, bytes, Box::new(move || admit(&path))).await;
                v2::classify_upload(size, response)
            })
            .await
    }
}
