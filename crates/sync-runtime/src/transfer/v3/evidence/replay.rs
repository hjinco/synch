use super::*;
use sync_core::{Local, planner::Planner};
use sync_trace::evidence::push::{Image, Input};

fn work(worker: Worker) -> Result<Work<()>, &'static str> {
    match worker {
        Worker::Seal => Ok(Work::Seal),
        Worker::VerifyMetadata => Ok(Work::VerifyMetadata),
        Worker::ResolveMetadata => Ok(Work::ReplayMetadata(())),
        Worker::ResolveUpload => Ok(Work::ReplayUpload(())),
        _ => Err("No publication input"),
    }
}

pub(crate) fn window(mut event: Window) -> Option<Result<Window, &'static str>> {
    let Window::Admit {
        input,
        ref mut worker,
        ..
    } = event
    else {
        return None;
    };
    let observed = match input {
        Input::RecoveryPending => execution::Input::RecoveryPending,
        Input::Listed => execution::Input::Listed,
        Input::Legacy => execution::Input::Legacy,
        Input::Block {
            submitted,
            blocked,
            displaced,
            matches_source,
            proof,
        } => execution::Input::Block {
            operation: (),
            phase: if submitted {
                Phase::Submitted
            } else {
                Phase::Queued
            },
            blocked,
            displaced,
            matches_source,
            proof: proof.cast(),
        },
    };
    let Ok(command) = Planner::command(observed) else {
        return Some(Err("Invalid worker journal"));
    };
    *worker = crate::driver::trace::worker(command);
    Some(Ok(event))
}

pub(crate) fn replay(event: Push) -> Option<Result<Push, &'static str>> {
    decide(event).transpose()
}

// Recompute every derived field. In particular, a receipt check recorded
// on a branch that no longer reads it must show up as a difference.
fn decide(mut event: Push) -> Result<Option<Push>, &'static str> {
    use super::super::receipt;
    match event {
        Push::Plan {
            worker,
            image,
            ref mut result,
        } => {
            let local = match image {
                Image::Deleted => Local::Verified(None),
                Image::Verified => Local::Verified(Some(())),
                Image::Unverified => Local::Unverified,
            };
            *result = plan(
                work(worker)?
                    .plan(local)
                    .map_err(|_| "Invalid push input")?,
            );
        }
        Push::Recover {
            upload,
            push,
            retained,
            ref mut result,
        } => {
            *result = receipt::policy(upload, push, retained).cast();
        }
        Push::History {
            observed: None,
            confirmed: None,
        } => return Ok(None),
        Push::History {
            observed,
            ref mut confirmed,
        } => {
            *confirmed = observed.map(|h| receipt::History::confirmed(h.cast()));
        }
        Push::Metadata {
            replay,
            ref mut retained,
            ref mut result,
        } => {
            let command = if replay {
                push::Metadata::Replay(())
            } else {
                push::Metadata::Verify
            };
            let input = retained.take();
            *result = metadata(command.verified(|| *retained.insert(input.unwrap_or(false))));
            if retained.is_some() && input.is_none() {
                return Err("Missing receipt check");
            }
        }
        Push::Claim {
            worker,
            ref mut retained,
            ref mut result,
        } => {
            let input = retained.take();
            *result =
                Planner::claim(work(worker)?, || *retained.insert(input.unwrap_or(false))).cast();
            if retained.is_some() && input.is_none() {
                return Err("Missing claim receipt check");
            }
        }
        Push::Resume {
            before,
            receipt,
            ref mut result,
        } => {
            *result = BeforeRefresh::resume(before.cast(), receipt.map(Cast::cast)).cast();
        }
        Push::FollowUp {
            deleted,
            same_content,
            ref mut result,
        } => {
            *result = push::FollowUp::decide(deleted, same_content).cast();
        }
        _ => return Ok(None),
    }
    Ok(Some(event))
}
