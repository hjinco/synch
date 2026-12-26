use super::*;
use crate::execution::mutation::{self, Edit, Writer};
pub use sync_core::planner::recovery::install::Repair;
use sync_core::planner::{
    Planner,
    recovery::{install::RepairAction, merge::Preserve},
};
use sync_rules as rules;
use sync_vault_store::{Row, Update};

#[allow(async_fn_in_trait)]
pub trait JournalWrite: Writer {
    async fn journal_excluded(&self, path: &str) -> Result<bool, Self::Error>;
    async fn save_remote(&self) -> Result<(), Self::Error>;
    async fn save_update(&self, update: Update) -> Result<(), Self::Error>;
    async fn installed(&self, path: &str) -> Result<(), Self::Error>;
    async fn notify(&self) -> Result<(), Self::Error>;
    async fn backup(&self, path: &str) -> Result<(), Self::Error>;
    async fn replace_disk(&self, path: &str) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait DownloadIo: JournalWrite {
    async fn disk(&self, path: &str) -> Result<Option<String>, Self::Error>;
    async fn moved(&self) -> Result<bool, Self::Error>;
    async fn other_owner(&self, path: &str) -> Result<bool, Self::Error>;
    async fn inspect(
        &self,
        path: &str,
        restore_previous: bool,
        check_partial: bool,
    ) -> Result<Repair, Self::Error>;
    async fn displace(&self, path: &str, restore_previous: bool) -> Result<(), Self::Error>;
    async fn create_disk(&self, path: &str) -> Result<(), Self::Error>;
    async fn discard_stage(&self) -> Result<(), Self::Error>;
    async fn cache(&self) -> Result<(), Self::Error>;
    async fn clear(&self) -> Result<(), Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait MergeIo: JournalWrite {
    async fn source(&self, path: &str) -> Result<Option<String>, Self::Error>;
    async fn copy(&self) -> Result<bool, Self::Error>;
    async fn partial_merge(&self, check_partial: bool) -> Result<bool, Self::Error>;
    async fn mark_installed(&self) -> Result<(), Self::Error>;
    async fn commit_merge(&self) -> Result<(), Self::Error>;
}

async fn rebase<I: JournalWrite>(
    io: &I,
    base: &Row,
    path: &str,
    hash: Option<&str>,
) -> Result<(), I::Error> {
    // Persist the incoming revision even if a crash interrupts the subsequent edit.
    io.save_remote().await?;
    let edit = match hash {
        Some(hash) => Edit::Upsert {
            local_path: path,
            hash,
            previous: None,
            stat: None,
        },
        None => Edit::Delete,
    };
    let update = mutation::EditIntent {
        entry_id: &base.entry_id,
        remote_path: path,
        base: Some(base),
        edit,
    }
    .prepare(io, Some(hash.is_some() && rules::cache_merge_base(path)))
    .await?;
    io.save_update(update.into()).await
}

async fn repair_download<I: DownloadIo>(
    io: &I,
    path: &str,
    exists: bool,
    restore: bool,
    write: Write,
) -> Result<bool, I::Error> {
    if write == Write::None {
        return Ok(true);
    }
    let repair = io
        .inspect(path, restore, write == Write::VerifyPartial)
        .await?;
    match write.repair(exists, repair) {
        RepairAction::Preserve => return Ok(false),
        RepairAction::Replace { backup } => {
            if backup {
                io.backup(path).await?;
            }
            io.replace_disk(path).await?;
        }
        RepairAction::Publish { displace, create } => {
            // Move the live file before replacing it. A concurrent editor may
            // have saved a newer version since we inspected the bytes.
            if displace {
                io.displace(path, restore).await?;
            }
            if create {
                io.create_disk(path).await?;
            }
            io.discard_stage().await?;
        }
    }
    Ok(true)
}

/// Only resolved entries can discard staged files and remove their journal.
/// A watcher can move a file outside selection after discovery.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum ReplayOutcome {
    Resolved,
    Deferred,
}

pub(super) async fn replay_download<I: DownloadIo>(
    io: &I,
    base: &Row,
    run: Download,
) -> Result<ReplayOutcome, I::Error> {
    let path = &run.path;
    if Some(path) != base.path.as_ref() && io.journal_excluded(path).await? {
        return Ok(ReplayOutcome::Deferred);
    }
    let disk = io.disk(path).await?;
    let moved = io.moved().await?;
    let mut action = run.plan(disk.as_deref(), moved, None);
    if action == DownloadAction::ReadOwner {
        action = run.plan(disk.as_deref(), moved, Some(io.other_owner(path).await?));
    }
    let DownloadAction::Install {
        restore_previous,
        write,
        after,
    } = action
    else {
        return Ok(ReplayOutcome::Resolved);
    };
    if !repair_download(io, path, disk.is_some(), restore_previous, write).await? {
        return Ok(ReplayOutcome::Resolved);
    }
    match after {
        AfterWrite::Done => (),
        AfterWrite::Commit => {
            io.installed(path).await?;
            io.clear().await?;
        }
        AfterWrite::Rebase => {
            if rules::cache_merge_base(path) {
                io.cache().await?;
            }
            rebase(io, base, path, Some(&run.target_hash)).await?;
            io.notify().await?;
        }
    }
    Ok(ReplayOutcome::Resolved)
}

/// Keep the live source, including an edit made while the conflict copy was saved.
pub async fn preserve<I: MergeIo>(
    io: &I,
    base: &Row,
    path: &str,
    merged: &str,
    mut latest: Option<String>,
) -> Result<bool, I::Error> {
    let mut copied = None;
    loop {
        match Planner::preserve(
            latest.as_deref(),
            merged,
            base.hash.as_deref(),
            Some(path) == base.path.as_deref(),
            copied.is_some(),
        ) {
            Preserve::Copy => {
                copied = Some(io.copy().await?);
                latest = io.source(path).await?;
            }
            Preserve::Installed => {
                io.installed(path).await?;
                break;
            }
            Preserve::Rebase => {
                rebase(io, base, path, latest.as_deref()).await?;
                break;
            }
        }
    }
    Ok(copied.unwrap_or(false))
}

pub(super) async fn replay_merge<I: MergeIo>(
    io: &I,
    base: &Row,
    run: Merge,
) -> Result<ReplayOutcome, I::Error> {
    let path = &run.path;
    if Some(path) != base.path.as_ref() && io.journal_excluded(path).await? {
        return Ok(ReplayOutcome::Deferred);
    }
    let disk = io.source(path).await?;
    let action = run.plan(disk.as_deref());
    match action {
        MergeAction::Done => return Ok(ReplayOutcome::Resolved),
        MergeAction::Preserve => {
            preserve(io, base, path, &run.merged_hash, disk).await?;
        }
        MergeAction::Rebase => rebase(io, base, path, disk.as_deref()).await?,
        MergeAction::Commit => io.commit_merge().await?,
        MergeAction::CheckPartial | MergeAction::SaveMerged => {
            if io
                .partial_merge(action == MergeAction::CheckPartial)
                .await?
            {
                // Even a matching prefix can be an independent edit.
                io.backup(path).await?;
                io.replace_disk(path).await?;
                io.mark_installed().await?;
                io.commit_merge().await?;
            } else {
                preserve(io, base, path, &run.merged_hash, disk).await?;
            }
        }
    }
    io.notify().await?;
    Ok(ReplayOutcome::Resolved)
}
