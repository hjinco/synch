//! Block transfers share the same queue for scheduled, history, targeted
//! and replica pulls. The adapter never selects a different live socket.
use super::{Session, SyncProtocol, queue::Queue, session::Scope};
use crate::{
    SessionStore,
    driver::{PushResult, connection::Socket},
    session::{Attachment, FileVersion, LocalHost, RulesHost},
    transfer::{PullMode, Work},
};
use sync_resources::transfer::Direction;

pub(in crate::transfer) async fn execute<H: Session + ?Sized>(
    host: &H,
    socket: &H::Socket,
    attachment: &Attachment<H::Store>,
    id: u64,
    work: Work,
) -> Result<PushResult, H::Error> {
    Box::pin(drain(host, socket, attachment, id, Drain::Transfer(work))).await
}

pub(in crate::transfer) async fn pull_replica<H: Session>(
    host: &H,
    attachment: &Attachment<H::Store>,
    version: FileVersion,
    socket: H::Socket,
) -> Result<(), H::Error> {
    use crate::runtime::activity;

    host.runtime()
        .activity(host.progress(), activity::Kind::Pull, async |activity| {
            drain(host, &socket, attachment, activity, Drain::Replica(version))
                .await
                .map(drop)
        })
        .await
}

enum Drain {
    Transfer(Work),
    Replica(FileVersion),
}

// Both directions use the original attachment, including across scan, replay,
// token refresh and progress callbacks. Do not reopen the latest live socket.
async fn drain<R: Session + ?Sized>(
    run: &R,
    socket: &R::Socket,
    bound: &Attachment<R::Store>,
    activity: u64,
    work: Drain,
) -> Result<PushResult, R::Error> {
    let engine = run.runtime();
    let files = run.files();
    let (direction, phase) = match work {
        Drain::Transfer(Work::Push { .. }) => (Direction::Upload, "push"),
        Drain::Transfer(Work::Pull(_)) | Drain::Replica(_) => (Direction::Download, "pull"),
    };
    socket.require_protocol(SyncProtocol::V3)?;
    let policy = if let Drain::Replica(version) = work {
        // A cold replica has no in-memory replay state. It cannot finish
        // a v2 installation or merge without authorizing local mutations.
        let policy = bound.files_at(&files, version, phase)?;
        if bound.store.has_write_journals().await? {
            return Err(R::invalid(crate::session::PENDING_CHANGES));
        }
        policy
    } else {
        engine
            .session
            .ensure_transfer_scan(&files, &bound.watch, phase)
            .await?;
        let policy = bound.file_operation(&files, phase)?;
        files.replay_files(bound).await?;
        policy
    };
    let scope = Scope::new(run, socket, policy, phase);
    let (vault, host) = scope.open(direction).await?;
    let check = || scope.check();
    // Keep every collector scoped to the negotiated socket and this drain.
    let scheduled = direction == Direction::Upload
        || matches!(work, Drain::Transfer(Work::Pull(PullMode::Scheduled)));
    let read_only = matches!(work, Drain::Replica(_));
    let mut blocks = bound.blocks(host, vault);
    if scheduled || read_only {
        blocks.batches = Some(Default::default());
    }
    let queue = Queue {
        read_only,
        schedule: scheduled.then_some(&engine.session.scheduler.schedule),
        events: engine.event_gate(),
        blocks,
        store: &bound.store,
        selection: scope.policy.selection(),
        check: &check,
        report: &|progress| engine.report_progress(run.progress(), activity, progress),
    };
    let scan = async || crate::session::queue_scan(files.clone())?.await.map(drop);
    match work {
        Drain::Transfer(Work::Push {
            generation,
            priority,
        }) => {
            return queue
                .push_with_scan(priority, || scope.policy.should_yield(generation), scan)
                .await;
        }
        Drain::Transfer(Work::Pull(PullMode::Recover(ids))) => {
            queue.pull_with_scan(Some(ids), scan).await?
        }
        Drain::Transfer(Work::Pull(PullMode::Scheduled)) => {
            queue.pull_with_scan(None, scan).await?;
            check()?;
            if !engine.session.scheduler.schedule.borrow().pull_paused()
                && engine.session.pending_config(&files)?
            {
                let rules = files.current_rules()?;
                engine
                    .session
                    .after_pull(&rules.rules, async |ids| {
                        queue.restore_settings(&ids, true).await.map(drop)
                    })
                    .await?;
            }
        }
        // History already holds the local queue ticket, and a replica
        // cannot authorize local edits. Leave receipt scans for normal sync.
        Drain::Transfer(Work::Pull(PullMode::History)) | Drain::Replica(_) => {
            queue.pull_without_scan(None).await?
        }
    }
    Ok(PushResult::default())
}
