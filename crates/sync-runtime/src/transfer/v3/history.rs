//! Keep the same attachment and authenticated socket through restore and follow-up pull.
use super::{Remote, Session, SyncProtocol, session::Scope};
use crate::{
    SessionStore,
    driver::connection::Socket,
    history::{Entry, Restored, Version},
    session::{Attachment, LocalHost},
    transfer::{PullMode, Work},
};
use sync_resources::transfer::Direction;

const NEEDS_PULL: &str = "Restore committed. Sync again to apply it locally.";

pub async fn restore_deleted<H: Session>(
    run: &H,
    socket: &H::Socket,
    entries: Vec<Entry>,
    message: fn(H::Error) -> String,
) -> Result<Restored, H::Error> {
    let (scope, attachment) = Scope::attach(run, socket, "history restore")?;
    scope.policy.host.replay_files(&attachment).await?;
    let (vault, host) = scope.open(Direction::Upload).await?;
    let blocks = attachment.blocks(host, vault);
    let cursor = attachment.store.cursor().await?;
    scope.check_files()?;
    let (mut result, accepted) = blocks
        .guarded(blocks.restore_deleted(entries, cursor, message))
        .await?;
    scope.check_files()?;
    if accepted.is_empty() {
        return Ok(result);
    }
    let pull = Box::pin(pull_history(run, socket, &attachment)).await;
    scope.check_files()?;
    let failure = pull.err().map(message);
    for revision in accepted {
        let id = revision.entry_id.to_string();
        let installed = sync_vault_store::by_id(attachment.store.tables(), &id)
            .await
            .map_err(Into::into)?;
        scope.check_files()?;
        if installed.is_some_and(|row| {
            row.base_revision == revision.revision
                && !row.base_deleted
                && row.local_known
                && !row.local_deleted
                && row.base_v3.as_ref().and_then(|v| v.content_ref) == revision.content_ref
        }) {
            result.restored += 1;
        } else {
            result.failed(id, failure.as_deref().unwrap_or(NEEDS_PULL));
        }
    }
    Ok(result)
}

/// The restore and subsequent pull share the socket and attachment.
pub async fn restore<H: Session>(
    run: &H,
    socket: &H::Socket,
    path: &str,
    entry: &Entry,
    version: &Version,
) -> Result<(), H::Error> {
    let (scope, attachment) = Scope::attach(run, socket, "history restore")?;
    scope.policy.host.replay_files(&attachment).await?;
    let (vault, host) = scope.open(Direction::Upload).await?;
    let blocks = attachment.blocks(host, vault);
    blocks
        .guarded(Box::pin(blocks.restore(path, entry, version)))
        .await?;
    scope.check_files()?;
    Box::pin(pull_history(run, socket, &attachment)).await?;
    scope.check_files()?;
    let installed = sync_vault_store::by_id(attachment.store.tables(), &entry.entry_id)
        .await
        .map_err(Into::into)?;
    scope.check_files()?;
    if installed.is_none_or(|row| row.base_revision <= entry.revision) {
        return Err(H::invalid(NEEDS_PULL));
    }
    Ok(())
}

/// Use the history socket, which can be isolated from scheduled sync.
pub async fn preview<H: Session, R>(
    run: &H,
    socket: &H::Socket,
    remote: Remote,
    consume: impl FnOnce(String, Vec<u8>) -> Result<R, H::Error>,
) -> Result<R, H::Error> {
    let (scope, attachment) = Scope::attach(run, socket, "version preview")?;
    let (vault, host) = scope.open(Direction::Download).await?;
    let blocks = attachment.blocks(host, vault);
    blocks
        .guarded(Box::pin(blocks.preview(remote, consume)))
        .await
}

/// Stay on the original authenticated block socket and attachment across a restore.
/// History holds the local queue ticket, so this drain must not request another scan.
async fn pull_history<H: Session + ?Sized>(
    run: &H,
    socket: &H::Socket,
    bound: &Attachment<H::Store>,
) -> Result<(), H::Error> {
    use crate::runtime::activity;
    bound.watch.call(H::Store::changed, || {
        socket.require_protocol(SyncProtocol::V3)
    })?;
    run.runtime()
        .activity(run.progress(), activity::Kind::Pull, async |id| {
            bound.watch.call(H::Store::changed, || {
                socket.require_protocol(SyncProtocol::V3)
            })?;
            super::execute(run, socket, bound, id, Work::Pull(PullMode::History))
                .await
                .map(drop)
        })
        .await
}
