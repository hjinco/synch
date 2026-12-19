//! Single operations and scheduled drains share block hosts. Only the queue
//! selects pages and advances the durable cursor.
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
pub trait Session: TransferHost<Store: crate::application::pull::PullStore> {
    async fn open_block<'a>(
        &'a self,
        socket: Self::Socket,
        policy: FileOperation<Self::Files<'a>>,
        upload: bool,
    ) -> Result<(Id, impl Host<Error = Self::Error>), Self::Error>;

    /// Use the history socket, which can be isolated from scheduled sync.
    async fn preview_retained<R>(
        &self,
        socket: Self::Socket,
        remote: Remote,
        consume: impl FnOnce(String, Vec<u8>) -> Result<R, Self::Error>,
    ) -> Result<R, Self::Error> {
        socket.require_protocol(SyncProtocol::V3)?;
        let attachment = self.runtime().attachment()?;
        let files = self.files();
        let policy = attachment.file_operation(&files, "version preview")?;
        let (vault, host) = self.open_block(socket, policy, false).await?;
        let blocks = attachment.blocks(host, vault, KeyVersion::MIN);
        blocks
            .guarded(Box::pin(blocks.preview(remote, consume)))
            .await
    }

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

use super::queue::Queue;
use crate::{
    operations::{Attachment, PullMode},
    push::adapter::Policy,
    scheduler::PushResult,
};

pub(in crate::application) enum Drain {
    Pull(PullMode),
    Replica(crate::operations::FileVersion),
    Push {
        generation: u64,
        priority: Vec<String>,
    },
}

// Both directions use the original attachment, including across scan, replay,
// token refresh and progress callbacks. Do not reopen the latest live socket.
pub(in crate::application) async fn drain<R: Session + ?Sized>(
    run: &R,
    socket: &R::Socket,
    bound: &Attachment<R::Store>,
    activity: u64,
    work: Drain,
) -> Result<PushResult, R::Error> {
    let engine = run.runtime();
    let files = run.files();
    let upload = matches!(work, Drain::Push { .. });
    let phase = if upload { "push" } else { "pull" };
    socket.require_protocol(SyncProtocol::V3)?;
    let policy = if let Drain::Replica(version) = work {
        // An isolated reader must not discover or replay local mutations.
        // Its rules were captured before even opening the socket.
        bound.files_at(&files, version, phase)?
    } else {
        engine
            .core
            .ensure_transfer_scan(&files, &bound.watch, phase)
            .await?;
        let policy = bound.file_operation(&files, phase)?;
        files.replay_files(bound).await?;
        policy
    };
    let check = || {
        policy.check(phase)?;
        socket.require_protocol(SyncProtocol::V3)
    };
    check()?;
    let (vault, host) = run
        .open_block(socket.clone(), policy.clone(), upload)
        .await?;
    check()?;
    // The current key provider exposes only the original vault key.
    let queue = Queue {
        read_only: matches!(work, Drain::Replica(_)),
        events: engine.event_gate(),
        blocks: bound.blocks(host, vault, KeyVersion::MIN),
        store: &bound.store,
        selection: policy.selection(),
        check: &check,
        report: &|progress| engine.report_progress(run.progress(), activity, progress),
    };
    match work {
        Drain::Push {
            generation,
            priority,
        } => {
            return queue
                .push(priority, || policy.should_yield(generation))
                .await;
        }
        Drain::Pull(PullMode::Recover(ids)) => queue.pull(Some(ids)).await?,
        Drain::Pull(PullMode::Scheduled | PullMode::History) | Drain::Replica(_) => {
            queue.pull(None).await?
        }
    }
    Ok(PushResult::default())
}
