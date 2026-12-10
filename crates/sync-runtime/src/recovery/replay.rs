use super::*;
use crate::{
    mutation::{self, Edit, Row, Update, Writer},
    rules,
};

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
    let update = mutation::prepare(
        io,
        &base.entry_id,
        path,
        Some(base),
        edit,
        Some(hash.is_some() && rules::auto_merge(path)),
    )
    .await?;
    io.save_update(update.into()).await
}

pub enum Repair {
    IndependentEdit,
    CompareText,
    Create,
    Remove,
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
    match repair {
        Repair::IndependentEdit => return Ok(false),
        Repair::CompareText => {
            if write != Write::ReplaceRenamedSource {
                io.backup(path).await?;
            }
            io.replace_disk(path).await?;
        }
        Repair::Create | Repair::Remove => {
            // Move the live file before replacing it. A concurrent editor may
            // have saved a newer version since we inspected the bytes.
            if exists {
                io.displace(path, restore).await?;
            }
            if matches!(repair, Repair::Create) {
                io.create_disk(path).await?;
            }
            io.discard_stage().await?;
        }
    }
    Ok(true)
}

/// False leaves the journal in place when a watcher moved the file outside selection.
pub async fn replay_download<I: DownloadIo>(
    io: &I,
    base: &Row,
    snapshot: Snapshot,
) -> Result<bool, I::Error> {
    let run = match snapshot.start() {
        Recovery::Done => return Ok(true),
        Recovery::Download(run) => run,
        _ => return Err(I::invalid("Expected a download journal")),
    };
    let path = &run.path;
    if Some(path) != base.path.as_ref() && io.journal_excluded(path).await? {
        return Ok(false);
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
        return Ok(true);
    };
    if !repair_download(io, path, disk.is_some(), restore_previous, write).await? {
        return Ok(true);
    }
    match after {
        AfterWrite::Done => (),
        AfterWrite::Commit => {
            io.installed(path).await?;
            io.clear().await?;
        }
        AfterWrite::Rebase => {
            if rules::auto_merge(path) {
                io.cache().await?;
            }
            rebase(io, base, path, Some(&run.target_hash)).await?;
            io.notify().await?;
        }
    }
    Ok(true)
}

/// Keep the live source, including an edit made while the conflict copy was saved.
pub async fn preserve<I: MergeIo>(
    io: &I,
    base: &Row,
    path: &str,
    merged: &str,
) -> Result<bool, I::Error> {
    let mut latest = io.source(path).await?;
    let mut copied = false;
    if latest.as_deref() != Some(merged) {
        copied = io.copy().await?;
        latest = io.source(path).await?;
    }
    if Some(path) == base.path.as_deref() && latest.is_some() && latest == base.hash {
        io.installed(path).await?;
    } else {
        rebase(io, base, path, latest.as_deref()).await?;
    }
    Ok(copied)
}

pub async fn replay_merge<I: MergeIo>(
    io: &I,
    base: &Row,
    snapshot: Snapshot,
) -> Result<bool, I::Error> {
    let run = match snapshot.start() {
        Recovery::Done => return Ok(true),
        Recovery::Merge(run) => run,
        _ => return Err(I::invalid("Expected a merge journal")),
    };
    let path = &run.path;
    if Some(path) != base.path.as_ref() && io.journal_excluded(path).await? {
        return Ok(false);
    }
    let disk = io.source(path).await?;
    let action = run.plan(disk.as_deref());
    match action {
        MergeAction::Done => return Ok(true),
        MergeAction::Preserve => {
            preserve(io, base, path, &run.merged_hash).await?;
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
                io.copy().await?;
                rebase(io, base, path, disk.as_deref()).await?;
            }
        }
    }
    io.notify().await?;
    Ok(true)
}
