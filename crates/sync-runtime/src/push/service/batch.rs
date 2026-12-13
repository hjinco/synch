use super::{
    Action, Commit, Deferral, Driver, Open, Outcome, Progress, Publication, Staged, Submission,
    Upload, UploadBlock, prepare,
};
use std::cell::RefCell;

pub(super) async fn prepare<I: Upload>(
    io: &I,
    id: &str,
    file: &I::File,
    progress: &Progress,
) -> Result<Outcome, I::Error> {
    io.authenticate(file).await?;
    progress
        .register(io.mutation_id(file))
        .map_err(I::invalid)?;
    let input = match io.open(file).await? {
        Open::Deferred => return Ok(Outcome::Deferred),
        Open::Retry => return Ok(Outcome::Retry),
        Open::Inspect(input) => input,
    };
    if input.request.entry_id != id {
        return Err(I::invalid("Push entry changed during preparation"));
    }
    let block = match prepare::inspect(&input).map_err(|e| I::invalid(&e))? {
        prepare::Action::Delete => {
            return Ok(Outcome::Ready(
                Publication::new(input.request, None).map_err(I::invalid)?,
            ));
        }
        prepare::Action::Block(block) => block,
        prepare::Action::Upload(plan) => {
            let staged = match io.size(file).await? {
                Some(stored_bytes) => Staged::TooLarge { stored_bytes },
                None => io.stage(file, plan).await?,
            };
            match staged {
                Staged::Ready(content) => {
                    return Ok(Outcome::Ready(
                        Publication::new(input.request, Some(content)).map_err(I::invalid)?,
                    ));
                }
                Staged::Retry => return Ok(Outcome::Retry),
                Staged::Quota => return Ok(Outcome::Quota),
                Staged::Blocked(reason) => return Ok(Outcome::Blocked(reason)),
                Staged::TooLarge { stored_bytes } => UploadBlock::FileTooLarge { stored_bytes },
            }
        }
    };
    io.block(file, block).await?;
    Ok(Outcome::Blocked(block.reason()))
}

pub(super) type Batch<F> = Vec<(F, Outcome)>;

pub(super) async fn commit<I: Commit>(
    io: &I,
    driver: &RefCell<Driver>,
    batch: &[(I::File, Outcome)],
    restored: &mut Vec<I::File>,
    progress: &Progress,
) -> Result<(), I::Error> {
    let complete = |file: &I::File| progress.complete(io.mutation_id(file)).map_err(I::invalid);
    let mut entries = vec![];
    for (file, outcome) in batch {
        let reason = match outcome {
            Outcome::Ready(publication) => {
                entries.push(Submission { file, publication });
                continue;
            }
            Outcome::Deferred => {
                complete(file)?;
                continue;
            }
            Outcome::Retry => "requeued",
            Outcome::Quota => "storage_quota_exceeded",
            Outcome::Blocked(reason) => reason.as_str(),
        };
        io.failed(file, reason)?;
    }
    if entries.is_empty() {
        return Ok(());
    }
    let send = async {
        let (checks, verification) = io.verify(&entries).await?;
        if checks.len() != entries.len() {
            return Err(I::invalid("Missing push verification"));
        }
        let mut ready = vec![];
        for (submission, check) in entries.iter().zip(checks) {
            let Submission { file, publication } = *submission;
            if let Some(reason) = check {
                driver
                    .borrow_mut()
                    .defer(publication.request().entry_id.clone(), reason);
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
                ready.push(Submission { file, publication });
            }
        }
        entries = ready;
        if entries.is_empty() {
            return Ok(None);
        }
        let replies = io.send(&entries, verification).await?;
        let requests = entries
            .iter()
            .map(|submission| submission.publication.request().clone())
            .collect();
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
            for submission in &entries {
                io.end_transfer(submission.file, false)?;
                io.failed(submission.file, "commit_failed")?;
            }
            return Err(e);
        }
    };
    for id in effects.forget {
        io.forget(&id)?;
    }
    let mut accepted = vec![];
    for (submission, revision) in entries.iter().zip(effects.revisions) {
        let file = submission.file;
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
        let file = entries[index].file;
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
