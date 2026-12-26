//! Whole-file adapter for negotiated legacy sessions. Revalidate the
//! socket after scans, before opening a workspace and on every HTTP retry.
mod download;
mod policy;
pub mod pull;
pub mod push;
pub(crate) mod run;
mod upload;
mod workspace;
pub use download::Downloads;
pub(super) use run::{execute, with_workspace};
pub use upload::UploadContent;
pub use workspace::{PullPlatform, PullWorkspace};

use crate::{
    driver::{PushResult, connection::Socket},
    ports::TransferHost,
    session::{Attachment, FileOperation},
    transfer::PullMode,
};
use push::adapter;
use std::borrow::Borrow;
use sync_protocol::realtime::SyncProtocol;

type Check<E> = Box<dyn Fn() -> Result<(), E>>;

pub struct Upload<T, H> {
    pub store: T,
    pub policy: FileOperation<H>,
    pub vault: String,
}

/// Platforms that negotiate v2 supply the whole-file workspace and upload I/O.
#[allow(async_fn_in_trait)]
pub trait LegacyHost: TransferHost {
    type Workspace: pull::Workspace<Error = Self::Error>;
    fn pull_workspace(
        &self,
        store: Self::Store,
        policy: FileOperation<Self::Files<'_>>,
        socket: &Self::Socket,
        activity: u64,
    ) -> (impl Borrow<Self::Workspace>, pull::Options);
    fn upload_workers(&self) -> Option<usize>;
    async fn upload_vault(&self) -> Result<String, Self::Error>;
    fn open_upload<'a>(
        &'a self,
        socket: &'a Self::Socket,
        upload: Upload<Self::Store, Self::Files<'a>>,
    ) -> Result<impl push::Host<Error = Self::Error> + 'a, Self::Error>;
}

/// V3-only hosts reject a protocol mismatch before opening any whole-file I/O.
#[allow(async_fn_in_trait)]
pub trait LegacyTransfers: TransferHost {
    async fn pull_legacy(
        &self,
        _socket: &Self::Socket,
        _attachment: Attachment<Self::Store>,
        _id: u64,
        _mode: PullMode,
    ) -> Result<(), Self::Error> {
        Err(Self::Socket::protocol_error())
    }
    async fn push_legacy(
        &self,
        _socket: &Self::Socket,
        _attachment: Attachment<Self::Store>,
        _id: u64,
        _protocol: SyncProtocol,
        _priority: Vec<String>,
        _run: u64,
    ) -> Result<PushResult, Self::Error> {
        Err(Self::Socket::protocol_error())
    }
}

impl<H: LegacyHost + ?Sized> LegacyTransfers for H {
    async fn pull_legacy(
        &self,
        socket: &Self::Socket,
        attachment: Attachment<Self::Store>,
        id: u64,
        mode: PullMode,
    ) -> Result<(), Self::Error> {
        run::pull::<_, H::Workspace, _>(&self.files(), attachment, mode, |store, policy| {
            // A scan may have suspended after choosing this session.
            socket.require_protocol(SyncProtocol::V2)?;
            Ok(self.pull_workspace(store, policy, socket, id))
        })
        .await
    }
    async fn push_legacy(
        &self,
        socket: &Self::Socket,
        attachment: Attachment<Self::Store>,
        id: u64,
        protocol: SyncProtocol,
        priority: Vec<String>,
        run: u64,
    ) -> Result<PushResult, Self::Error> {
        if protocol != SyncProtocol::V2 {
            return Err(Self::Socket::protocol_error());
        }
        let engine = self.runtime();
        let workers = self.upload_workers();
        run::push(
            &self.files(),
            attachment,
            adapter::Batch {
                report: &|snapshot| engine.report_progress(self.progress(), id, snapshot),
                priority,
                workers,
                generation: Some(run),
            },
            async || {
                // Scan and replay can suspend after selecting the batch.
                socket.require_protocol(SyncProtocol::V2)?;
                self.upload_vault().await
            },
            |store, policy, vault| {
                socket.require_protocol(SyncProtocol::V2)?;
                self.open_upload(
                    socket,
                    Upload {
                        store,
                        policy,
                        vault,
                    },
                )
            },
        )
        .await
    }
}
