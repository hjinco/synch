use super::{Action, Commit, Deferral, Driver, Open, Outcome, Progress, Staged, Upload, prepare};
use std::cell::RefCell;

pub(super) async fn prepare<I: Upload>(
    io: &I,
    id: &str,
    file: &I::File,
    progress: &Progress,
) -> Result<Outcome, I::Error> {
    io.authenticate(file).await?;
    progress
        .register(io.mutation_id(file)?)
        .map_err(I::invalid)?;
    let input = match io.open(file).await? {
        Open::Deferred => return Ok(Outcome::Deferred),
        Open::Retry => return Ok(Outcome::Retry),
        Open::Inspect(input) => input,
    };
    if input.request.entry_id != id {
        return Err(I::invalid("Push entry changed during preparation"));
    }
    match prepare::inspect(&input).map_err(|e| I::invalid(&e))? {
        prepare::Action::Delete => Ok(Outcome::Ready(input.request)),
        prepare::Action::Block => {
            io.block(file, None).await?;
            Ok(Outcome::IncompatiblePath)
        }
        prepare::Action::Upload {
            reuse_base,
            retain_ciphertext,
        } => {
            if let Some(bytes) = io.size(file).await? {
                io.block(file, Some(bytes)).await?;
                return Ok(Outcome::FileTooLarge);
            }
            Ok(match io.stage(file, reuse_base, retain_ciphertext).await? {
                Staged::Ready => Outcome::Ready(input.request),
                Staged::Retry => Outcome::Retry,
                Staged::Quota => Outcome::Quota,
                Staged::Blocked => Outcome::FileTooLarge,
                Staged::TooLarge { stored_bytes } => {
                    io.block(file, Some(stored_bytes)).await?;
                    Outcome::FileTooLarge
                }
            })
        }
    }
}

pub(super) type Batch<F> = Vec<(F, Outcome)>;

pub(super) async fn commit<I: Commit>(
    io: &I,
    driver: &RefCell<Driver>,
    batch: &[(I::File, Outcome)],
    restored: &mut Vec<I::File>,
    progress: &Progress,
) -> Result<(), I::Error> {
    let complete = |file: &I::File| progress.complete(io.mutation_id(file)?).map_err(I::invalid);
    let mut entries = vec![];
    for (file, outcome) in batch {
        let reason = match outcome {
            Outcome::Ready(request) => {
                entries.push((file, request.as_ref()));
                continue;
            }
            Outcome::Deferred => {
                complete(file)?;
                continue;
            }
            Outcome::Retry => "requeued",
            Outcome::Quota => "storage_quota_exceeded",
            Outcome::IncompatiblePath => "incompatible_path",
            Outcome::FileTooLarge => "file_too_large",
        };
        io.failed(file, reason)?;
    }
    if entries.is_empty() {
        return Ok(());
    }
    let send = async {
        let mut files: Vec<_> = entries.iter().map(|(file, _)| (*file).clone()).collect();
        let (checks, verification) = io.verify(&files).await?;
        if checks.len() != files.len() {
            return Err(I::invalid("Missing push verification"));
        }
        let mut ready = vec![];
        for (&(file, request), check) in entries.iter().zip(checks) {
            if let Some(reason) = check {
                driver.borrow_mut().defer(request.entry_id.clone(), reason);
                let message = match reason {
                    Deferral::Restored => {
                        restored.push(file.clone());
                        "delete_restored"
                    }
                    Deferral::Superseded => "delete_superseded",
                    Deferral::Excluded => "excluded",
                };
                io.end_transfer(file, false)?;
                complete(file)?;
                io.failed(file, message)?;
            } else {
                ready.push((file, request));
            }
        }
        entries = ready;
        if entries.is_empty() {
            return Ok(None);
        }
        files.clear();
        files.extend(entries.iter().map(|(file, _)| (*file).clone()));
        let requests = entries
            .iter()
            .map(|(_, request)| (*request).clone())
            .collect();
        let replies = io.send(&files, verification).await?;
        driver
            .borrow_mut()
            .match_results(requests, replies)
            .map(Some)
            .map_err(|e| I::invalid(&e))
    }
    .await;
    let effects = match send {
        Ok(None) => return Ok(()),
        Ok(Some(value)) => value,
        Err(e) => {
            for &(f, _) in &entries {
                io.end_transfer(f, false)?;
                io.failed(f, "commit_failed")?;
            }
            return Err(e);
        }
    };
    for id in effects.forget {
        io.forget(&id)?;
    }
    let mut accepted = vec![];
    for (&(file, _), revision) in entries.iter().zip(effects.revisions) {
        io.end_transfer(file, revision.is_some())?;
        if let Some(revision) = revision {
            accepted.push((file.clone(), revision))
        }
    }
    if !accepted.is_empty() {
        if let Err(e) = io.persist(&accepted).await {
            for (file, _) in &accepted {
                io.failed(file, "local_commit_failed")?;
            }
            return Err(e);
        }
        driver.borrow_mut().applied().map_err(I::invalid)?;
        for (file, revision) in &accepted {
            complete(file)?;
            io.completed(file, *revision)?;
        }
    }
    for repair in effects.repairs {
        let crate::push::commit::RepairEffect {
            index,
            error,
            action,
        } = repair;
        let (file, _) = entries[index];
        let copied = if matches!(action, Action::Stale) {
            false
        } else {
            match io.repair(file, &error, action).await {
                Ok(copied) => copied,
                Err(e) => {
                    io.failed(file, "rejected")?;
                    return Err(e);
                }
            }
        };
        let reason = driver.borrow_mut().repaired(copied).map_err(I::invalid)?;
        if reason == "requeued" {
            complete(file)?
        }
        io.failed(file, reason)?;
    }
    Ok(())
}
