//! Select the upload implementation once per drain. Only the selected
//! adapter receives its own evidence from previous attempts.
use super::{
    admission::Admission,
    commit,
    service::PushResult,
    storage::Backend,
    v2,
    workspace::{FilePolicy, Files},
};
use crate::{FileStatus, Operation, SessionStore, mutation::Writer, realtime::SyncProtocol};
use std::rc::Rc;
use sync_content::ports;
use sync_vault_store::Stat;

/// Before sending, validate both the attachment and live selection. After
/// a server commit, persist the reply even if the selection has changed.
pub(crate) trait Policy<E>: FilePolicy<E> {
    fn watch_push(&self, generation: u64, admission: &Rc<Admission>);
    fn should_yield(&self, generation: u64) -> bool;
    fn check_attachment(&self) -> Result<(), E>;
    fn admit_upload(&self, path: &str) -> Result<(), E>;
}

pub(crate) struct Batch<'a, E> {
    pub protocol: SyncProtocol,
    pub max_file_size_bytes: u64,
    pub report: &'a dyn Fn(crate::Progress) -> Result<(), E>,
    pub priority: Vec<String>,
    pub workers: Option<usize>,
    pub generation: Option<u64>,
}

pub(crate) struct Session<T> {
    pub state: crate::coordinator::Coordinator,
    pub store: T,
    pub vault: String,
}

#[derive(Default)]
pub(crate) struct Uploads {
    v2: v2::uploads::Uploads,
}

impl Uploads {
    pub(crate) async fn drain<H: Host, R: Policy<H::Error>, T: SessionStore<Error = H::Error>>(
        &self,
        host: H,
        cursor: u64,
        batch: Batch<'_, H::Error>,
        session: Session<T>,
        policy: R,
        rescan: impl AsyncFn() -> Result<(), H::Error>,
    ) -> Result<PushResult, H::Error> {
        match batch.protocol {
            SyncProtocol::V2 => {
                v2::adapter::drain(&self.v2, host, cursor, batch, session, policy, rescan).await
            }
            SyncProtocol::V3 => Err(H::Store::invalid(
                "Cannot publish v3 edits with the legacy writer",
            )),
        }
    }
}

type Transfer<H> = <<H as Host>::Uploads as ports::Stages<<H as Host>::Error>>::Transfer;

/// Platform resources for one push. File buffers stay in the host byte type.
#[allow(async_fn_in_trait)]
pub trait Host: Sized {
    type Error;
    type Payload;
    type Uploads: v2::payload::Host<Error = Self::Error> + Clone;
    type Store: Backend<Error = Self::Error, Bytes = <Self::Uploads as ports::Hash>::Bytes>;
    type Owners: crate::coordinator::Store<Error = Self::Error>;
    type Files: Files<Error = Self::Error>;
    type Writer: Writer<Error = Self::Error>;
    fn writer(&self) -> &Self::Writer;
    fn owners(&self) -> &Self::Owners;
    fn store(&self) -> &Self::Store;
    fn files(&self) -> &Self::Files;

    fn uploads(&self) -> &Self::Uploads;

    fn check_hidden(&self) -> bool;
    async fn stat(&self, path: &str) -> Result<Option<Stat>, Self::Error>;
    async fn file_size(&self, path: &str) -> Result<Option<f64>, Self::Error>;
    fn transfer(&self, path: &str, size: Option<f64>) -> Result<Transfer<Self>, Self::Error>;
    fn event(
        &self,
        operation: Operation,
        path: &str,
        status: FileStatus<'_>,
    ) -> Result<(), Self::Error>;
    fn notify_blocked(&self) -> Result<(), Self::Error>;
    fn interrupted(&self) -> bool {
        false
    }

    fn delay(&self, ms: u32) -> futures_util::future::LocalBoxFuture<'_, ()>;

    fn stalled(&self) -> Self::Error;
    fn encode_v2(&self, rows: &[v2::WireMutation<'_>]) -> Result<Self::Payload, Self::Error>;
    async fn send(
        &self,
        request: crate::realtime::Request,
        payload: Self::Payload,
    ) -> Result<Vec<commit::Reply>, Self::Error>;
}
