//! Whole-file host resources and batch inputs shared by native and Wasm.
//! The application adapter has already verified the negotiated protocol.
pub(crate) use super::v2::uploads::Uploads;
use super::{
    admission::Admission,
    commit,
    storage::Backend,
    v2,
    workspace::{FilePolicy, Files},
};
use crate::{FileStatus, Operation, mutation::Writer};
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
