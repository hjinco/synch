//! Run one operation against the connected socket and its current attachment.
//! Page selection and durable cursor advancement belong to the caller.
use super::{Host, Id, KeyVersion, Remote, SyncProtocol};
use crate::{
    application::TransferHost,
    operations::{FileOperation, LocalHost},
    scheduler::connection::Socket,
};
use sync_content::v3::FileDigest;

pub enum Task<'a> {
    Push {
        entry: Id,
        path: &'a str,
        base: u64,
        expected: FileDigest,
    },
    Install(&'a Remote),
}

#[allow(async_fn_in_trait)]
pub trait Session: TransferHost {
    async fn open_block<'a>(
        &'a self,
        socket: Self::Socket,
        policy: FileOperation<Self::Files<'a>>,
        upload: bool,
    ) -> Result<(Id, impl Host<Error = Self::Error>), Self::Error>;

    async fn sync_block(
        &self,
        version: KeyVersion,
        task: Task<'_>,
    ) -> Result<Option<u64>, Self::Error> {
        let engine = self.runtime();
        let socket = engine
            .links
            .session()
            .ok_or_else(|| Self::invalid("No connected session"))?;
        socket.require_protocol(SyncProtocol::V3)?;
        let attachment = engine.attachment()?;
        let files = self.files();
        let policy = attachment.file_operation(&files, "block transfer")?;
        files.replay_files(&attachment).await?;
        policy.check("block transfer")?;
        let (vault, host) = self
            .open_block(socket, policy, matches!(task, Task::Push { .. }))
            .await?;
        let blocks = attachment.blocks(host, vault, version);
        match task {
            Task::Push {
                entry,
                path,
                base,
                expected,
            } => blocks.push(entry, path, base, expected).await.map(Some),
            Task::Install(remote) => blocks.install(remote).await.map(|()| None),
        }
    }
}

impl<H: crate::operations::FileHost> FileOperation<H> {
    pub fn check_block(&self, path: &str, upload: bool) -> Result<(), H::Error> {
        let selection = self.select(path, false)?;
        if !selection.included || selection.managed_config || (!upload && !selection.accept_remote)
        {
            return Err(self.host.changed());
        }
        if upload {
            self.upload(path)
        } else {
            self.check("block download")
        }
    }
}
