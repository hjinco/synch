//! Queued requests own their buffers and admission checks until the transport
//! finishes. A host can call the check again immediately before sending.
use super::LiveSession;
use crate::{
    memory::RetryCache,
    operations::{FileHost, FileOperation},
    push::payload::Uploaded,
    scheduler::connection::{Abort, Socket},
    transfer::{Driver, Host, UploadFailure, v2},
};
use std::rc::Rc;
use sync_platform::Bytes;

type Check<E> = Box<dyn Fn() -> Result<(), E>>;

#[derive(Clone)]
pub struct BlobTransfers<H, D: Host> {
    driver: Driver<D>,
    vault: String,
    policy: FileOperation<H>,
}

#[derive(Clone)]
pub struct UploadContent<H, D: Host, B> {
    pub cache: Rc<RetryCache<B, D::Error>>,
    pub transfers: BlobTransfers<H, D>,
}

impl<S: Socket<Error: 'static>, A: Abort, D: Host<Error = S::Error>, B: Bytes + Clone>
    LiveSession<S, A, D, B>
{
    pub fn blob_transfers<H: FileHost<Error = S::Error>>(
        &self,
        vault: String,
        policy: FileOperation<H>,
    ) -> BlobTransfers<H, D> {
        BlobTransfers {
            driver: self.transfers.clone(),
            vault,
            policy,
        }
    }
    pub fn upload_content<H: FileHost<Error = S::Error>>(
        &self,
        vault: String,
        policy: FileOperation<H>,
    ) -> Result<UploadContent<H, D, B>, S::Error> {
        Ok(UploadContent {
            cache: self.retry_cache()?,
            transfers: self.blob_transfers(vault, policy),
        })
    }
}

impl<D: Host, H: FileHost<Error = D::Error> + 'static> BlobTransfers<H, D> {
    pub async fn download<B: Bytes + 'static>(
        &self,
        id: &str,
        log: D::Log,
        fetch: impl AsyncFnOnce(String, String, Check<D::Error>) -> Result<B, D::Error> + 'static,
    ) -> Result<B, D::Error> {
        let policy = self.policy.clone();
        let (vault, id) = (self.vault.clone(), id.to_owned());
        self.driver
            .download(log, async move {
                fetch(vault, id, Box::new(move || policy.check("pull"))).await
            })
            .await
    }

    /// Pass an owned buffer handle so queueing never requires a byte copy.
    pub async fn upload<B: Bytes + 'static>(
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
        let policy = self.policy.clone();
        let (vault, id, path) = (self.vault.clone(), id.to_owned(), path.to_owned());
        let size = bytes.len();
        self.driver
            .upload(log, async move {
                let response = send(vault, id, bytes, Box::new(move || policy.upload(&path))).await;
                v2::classify_upload(size, response)
            })
            .await
    }
}
