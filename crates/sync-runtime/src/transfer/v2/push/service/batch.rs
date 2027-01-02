use super::{
    Action, Admission, Commit, Deferral, Driver, Outcome, Progress, Published, QueueIo, Submission,
    Upload, Work,
};
use crate::execution::effects;
use std::cell::RefCell;
use sync_trace::evidence::{
    Detail, Subject,
    legacy::{Legacy, Receipt},
};

pub(in crate::transfer::v2::push) fn record(
    scope: &sync_trace::Scope,
    publication: &impl Published,
    event: Legacy,
) {
    let key = publication.key();
    scope.note(
        Subject::file(key.entry_id).with_submission(key.mutation_id),
        || Detail::Legacy(event),
    );
}

pub(super) async fn prepare<I: Upload>(
    io: &I,
    id: &str,
    file: &I::File,
    progress: &Progress,
    admission: &Admission,
) -> Result<Work<I>, I::Error> {
    if admission.stopped() {
        return Ok(Work::Unopened);
    }
    io.authenticate(file).await?;
    if admission.stopped() {
        return Ok(Work::Unopened);
    }
    progress
        .register(io.mutation_id(file))
        .map_err(I::invalid)?;
    io.stage(id, file, admission).await
}

pub(super) async fn upload<I: QueueIo>(
    io: &I,
    run: &RefCell<Driver>,
    id: &str,
    file: &I::File,
    pending: I::Pending,
) -> Result<Work<I>, I::Error> {
    let interrupt = io.interrupted()?;
    if !run
        .borrow_mut()
        .begin_upload(id, interrupt)
        .map_err(I::invalid)?
    {
        return Ok(Work::Cancelled);
    }
    io.transfer(file, pending).await
}

pub(super) type Batch<I> = Vec<(
    <I as super::FileIo>::File,
    Outcome<<I as Upload>::Publication>,
)>;

pub(super) async fn commit<I: Commit>(
    io: &I,
    driver: &RefCell<Driver>,
    batch: &[(I::File, Outcome<I::Publication>)],
    restored: &mut Vec<I::File>,
    progress: &Progress,
) -> Result<(), I::Error> {
    let complete = |file: &I::File| progress.complete(io.mutation_id(file)).map_err(I::invalid);
    let mut entries: Vec<Submission<'_, I>> = vec![];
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
                    .defer(publication.key().entry_id.to_owned(), reason);
                let message = match reason {
                    Deferral::Restored => {
                        restored.push(file.clone());
                        "delete_restored"
                    }
                    Deferral::Superseded
                        if publication.key().op == sync_content::Operation::Delete =>
                    {
                        "delete_superseded"
                    }
                    Deferral::Superseded => "requeued",
                    Deferral::Excluded => "excluded",
                };
                io.end_transfer(file, false)?;
                complete(file)?;
                io.failed(file, message)?;
            } else {
                if let Some(scope) = io.trace() {
                    record(scope, publication, Legacy::Prepared);
                }
                ready.push(Submission { file, publication });
            }
        }
        entries = ready;
        if entries.is_empty() {
            return Ok(None);
        }
        let replies = io.send(&entries, verification).await?;
        let requests: Vec<_> = entries
            .iter()
            .map(|submission| submission.publication)
            .collect();
        let matched = driver.borrow_mut().match_results(&requests, replies);
        if let Some(scope) = io.trace() {
            for (i, publication) in requests.iter().enumerate() {
                let status = match &matched {
                    Ok(effects) if effects.revisions[i].is_some() => Receipt::Accepted,
                    Ok(_) => Receipt::Rejected,
                    Err(_) => Receipt::Invalid,
                };
                record(scope, *publication, Legacy::Reply(status));
            }
        }
        matched.map(Some).map_err(|e| I::invalid(&e))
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
        let result = io.persist(&accepted).await;
        if let Some(scope) = io.trace() {
            let persisted = Legacy::Persisted(effects::completion(&result));
            for (file, _) in &accepted {
                scope.note(
                    Subject::default().with_submission(&io.mutation_id(file)),
                    || Detail::Legacy(persisted),
                );
            }
        }
        if let Err(e) = result {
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
        let crate::transfer::v2::push::commit::RepairEffect {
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
