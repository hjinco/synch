//! Bind scans, replay and the whole-file service to the original store and socket.
use super::{
    LegacyHost, LegacyTransfers, pull,
    push::{self, adapter},
};
use crate::{
    SessionStore,
    driver::{PushResult, connection::Socket},
    session::{Attachment, FileOperation, FileVersion, ScanHost, queue_scan},
    transfer::{PullMode, Work},
};
use std::borrow::Borrow;
use sync_protocol::realtime::SyncProtocol;

pub(in crate::transfer) async fn execute<H: LegacyTransfers + ?Sized>(
    host: &H,
    socket: &H::Socket,
    attachment: &Attachment<H::Store>,
    id: u64,
    work: Work,
) -> Result<PushResult, H::Error> {
    match work {
        Work::Pull(mode) => {
            host.pull_legacy(socket, attachment.clone(), id, mode)
                .await?;
            Ok(PushResult::default())
        }
        Work::Push {
            generation,
            priority,
        } => {
            host.push_legacy(
                socket,
                attachment.clone(),
                id,
                SyncProtocol::V2,
                priority,
                generation,
            )
            .await
        }
    }
}

pub(crate) async fn pull<R: ScanHost, I: pull::Workspace<Error = R::Error>, B: Borrow<I>>(
    host: &R,
    attachment: Attachment<R::FileStore>,
    mode: PullMode,
    open: impl FnOnce(R::FileStore, FileOperation<R>) -> Result<(B, pull::Options), R::Error>,
) -> Result<(), R::Error> {
    let session = host.session_state();
    let changed = || host.store_changed("pull");
    let watch = &attachment.watch;
    match &mode {
        PullMode::History => {
            watch.check(changed)?;
            if !session.scanned() {
                return Err(host.changed());
            }
        }
        PullMode::Scheduled | PullMode::Recover(_) => {
            session.ensure_transfer_scan(host, watch, "pull").await?
        }
    }
    if matches!(&mode, PullMode::Recover(ids) if ids.is_empty()) {
        return Ok(());
    }
    let operation = attachment.file_operation(host, "pull")?;
    let (io, mut options) = watch.call(changed, || open(attachment.store, operation.clone()))?;
    options.read_only = false;
    let check = |phase: &str| operation.check(phase);
    let service = pull::PullService::guarded(attachment.state, io.borrow(), options, &check);
    if let PullMode::Recover(ids) = mode {
        return watch
            .during(changed, async || service.recover_entry_states(ids).await)
            .await;
    }
    watch
        .during(changed, async || service.pull_once().await)
        .await?;
    if mode == PullMode::Scheduled && session.has_candidates() {
        let rules = watch.call(changed, || host.current_rules())?;
        session
            .after_pull(&rules.rules, async |ids| {
                host.restore(Some(ids)).await.map(drop)
            })
            .await?;
    }
    Ok(())
}

pub(crate) async fn push<R: ScanHost, H: adapter::Host<Error = R::Error>>(
    host: &R,
    attachment: Attachment<R::FileStore>,
    batch: adapter::Batch<'_, R::Error>,
    authorize: impl AsyncFnOnce() -> Result<String, R::Error>,
    open: impl FnOnce(R::FileStore, FileOperation<R>, String) -> Result<H, R::Error>,
) -> Result<PushResult, R::Error> {
    let session = host.session_state();
    let changed = || host.store_changed("push");
    let watch = &attachment.watch;
    session.ensure_transfer_scan(host, watch, "push").await?;
    watch
        .during(changed, async || host.replay_files(&attachment).await)
        .await?;
    let policy = attachment.file_operation(host, "push")?;
    if !session.scanned() {
        return Err(host.changed());
    }
    (batch.report)(push::progress::Progress::default().snapshot())?;
    let (vault, cursor) = policy
        .prepare_push(authorize, async || attachment.store.cursor().await)
        .await?;
    let io = watch.call(changed, || {
        open(attachment.store.clone(), policy.clone(), vault.clone())
    })?;
    session
        .uploaded_blobs
        .drain(
            io,
            cursor,
            batch,
            adapter::Session {
                state: attachment.state,
                store: attachment.store,
                vault,
            },
            policy,
            async || queue_scan(host.clone())?.await.map(drop),
        )
        .await
}

pub(in crate::transfer) async fn with_workspace<H: LegacyHost>(
    host: &H,
    attachment: &Attachment<H::Store>,
    version: FileVersion,
    socket: H::Socket,
    work: impl AsyncFnOnce(
        &H::Workspace,
        pull::Options,
        pull::Check<'_, H::Error>,
    ) -> Result<(), H::Error>,
) -> Result<(), H::Error> {
    use crate::runtime::activity;

    host.runtime()
        .activity(host.progress(), activity::Kind::Pull, async |activity| {
            let policy = attachment.files_at(&host.files(), version, "pull")?;
            socket.require_protocol(SyncProtocol::V2)?;
            let (io, options) =
                host.pull_workspace(attachment.store.clone(), policy.clone(), &socket, activity);
            work(io.borrow(), options, &|phase| policy.check(phase)).await
        })
        .await
}
