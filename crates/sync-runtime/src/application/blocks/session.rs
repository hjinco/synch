//! Single operations and scheduled drains share block hosts. Only the queue
//! selects pages and advances the durable cursor.
use super::{Host, Id, KeyVersion, Remote, SyncProtocol};
use crate::{
    application::LegacyTransfers,
    operations::{FileOperation, LocalHost, Runtime},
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
pub trait Session: LegacyTransfers<Store: crate::application::pull::PullStore> {
    async fn open_block<'a>(
        &'a self,
        socket: Self::Socket,
        policy: FileOperation<Self::Files<'a>>,
        upload: bool,
    ) -> Result<(Id, impl Host<Error = Self::Error>), Self::Error>;

    /// An explicit settings restore can precede the next scan. Recover
    /// selected current revisions without acknowledging unrelated changes.
    async fn reapply_settings(&self, socket: Self::Socket) -> Result<usize, Self::Error> {
        use crate::{application::pull::PullStore, rules::ConfigPath};
        use sync_vault_store::{ScanFields, Tables};
        socket.require_protocol(SyncProtocol::V3)?;
        let engine = self.runtime();
        let bound = engine.attachment()?;
        let files = self.files();
        let policy = bound.file_operation(&files, "settings restore")?;
        let check = || {
            policy.check("settings restore")?;
            socket.require_protocol(SyncProtocol::V3)
        };
        let rules = files.current_rules()?;
        if !rules.rules.vault_config_rules.enabled {
            return Ok(0);
        }
        files.replay_files(&bound).await?;
        let mut ids = std::collections::BTreeSet::new();
        // The explicit restore can run on every category change. Project only
        // unresolved identities and leave installed settings to incremental pull.
        let candidates = bound
            .store
            .tables()
            .scan(ScanFields::Reconcile, |r| {
                if !r.remote_known
                    || r.dirty
                    || (r.local_known
                        && r.local_deleted == r.remote_deleted
                        && r.local_hash == r.remote_hash
                        && r.local_v3 == r.remote_v3
                        && r.local_blob_id == r.remote_blob_id
                        && r.local_path == r.remote_path)
                    || r.remote_deleted && !r.local_known
                {
                    return None;
                }
                Some((r.entry_id.clone(), r.remote_path.clone()?))
            })
            .await
            .map_err(Into::into)?;
        for (id, path) in candidates {
            if rules.rules.config_path(&path) == ConfigPath::Enabled {
                ids.insert(id);
            }
        }
        for marker in bound.store.markers().await? {
            if rules.rules.config_path(&marker.path) == ConfigPath::Enabled {
                ids.insert(marker.entry_id);
            }
        }
        check()?;
        if ids.is_empty() {
            return Ok(0);
        }
        let (vault, host) = self
            .open_block(socket.clone(), policy.clone(), false)
            .await?;
        check()?;
        let queue = Queue {
            read_only: false,
            schedule: None,
            events: engine.event_gate(),
            blocks: bound.blocks(host, vault),
            store: &bound.store,
            selection: policy.selection(),
            check: &check,
            report: &|_| Ok(()),
        };
        queue
            .restore_settings(&ids.into_iter().collect::<Vec<_>>(), false)
            .await
    }

    async fn restore_deleted_retained(
        &self,
        socket: &Self::Socket,
        entries: Vec<crate::history::Entry>,
        message: fn(Self::Error) -> String,
    ) -> Result<crate::history::Restored, Self::Error> {
        socket.require_protocol(SyncProtocol::V3)?;
        let attachment = self.runtime().attachment()?;
        let files = self.files();
        let policy = attachment.file_operation(&files, "history restore")?;
        files.replay_files(&attachment).await?;
        let (vault, host) = self
            .open_block(socket.clone(), policy.clone(), true)
            .await?;
        policy.check("history restore")?;
        let blocks = attachment.blocks(host, vault);
        let cursor = crate::SessionStore::cursor(&attachment.store).await?;
        policy.check("history restore")?;
        let (mut result, accepted) = blocks
            .guarded(blocks.restore_deleted(entries, cursor, message))
            .await?;
        policy.check("history restore")?;
        if accepted.is_empty() {
            return Ok(result);
        }
        let pull = Box::pin(self.pull_session(socket, PullMode::History)).await;
        policy.check("history restore")?;
        let failure = pull.err().map(message);
        for revision in accepted {
            let id = revision.entry_id.to_string();
            let installed = sync_vault_store::by_id(attachment.store.tables(), &id)
                .await
                .map_err(Into::into)?;
            policy.check("history restore")?;
            if installed.is_some_and(|row| {
                row.base_revision == revision.revision
                    && !row.base_deleted
                    && row.local_known
                    && !row.local_deleted
                    && row.base_v3.as_ref().and_then(|v| v.content_ref) == revision.content_ref
            }) {
                result.restored += 1;
            } else {
                result.failed(
                    id,
                    failure
                        .as_deref()
                        .unwrap_or("Restore committed. Sync again to apply it locally."),
                );
            }
        }
        Ok(result)
    }

    /// The restore and subsequent pull share the socket and attachment.
    async fn restore_retained(
        &self,
        socket: &Self::Socket,
        path: &str,
        entry: &crate::history::Entry,
        version: &crate::history::Version,
    ) -> Result<(), Self::Error> {
        socket.require_protocol(SyncProtocol::V3)?;
        let attachment = self.runtime().attachment()?;
        let files = self.files();
        let policy = attachment.file_operation(&files, "history restore")?;
        files.replay_files(&attachment).await?;
        let (vault, host) = self
            .open_block(socket.clone(), policy.clone(), true)
            .await?;
        policy.check("history restore")?;
        let blocks = attachment.blocks(host, vault);
        blocks
            .guarded(Box::pin(blocks.restore(path, entry, version)))
            .await?;
        policy.check("history restore")?;
        Box::pin(self.pull_session(socket, PullMode::History)).await?;
        policy.check("history restore")?;
        let installed = sync_vault_store::by_id(attachment.store.tables(), &entry.entry_id)
            .await
            .map_err(Into::into)?;
        if installed.is_none_or(|row| row.base_revision <= entry.revision) {
            return Err(Self::invalid(
                "Restore committed. Sync again to apply it locally.",
            ));
        }
        Ok(())
    }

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
        let blocks = attachment.blocks(host, vault);
        blocks
            .guarded(Box::pin(blocks.preview(remote, consume)))
            .await
    }

    async fn sync_block(
        &self,
        version: KeyVersion,
        task: Task<'_>,
    ) -> Result<Option<u64>, Self::Error> {
        if version != crate::VAULT_KEY_VERSION {
            return Err(Self::invalid("Vault key version unavailable"));
        }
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
        let blocks = attachment.blocks(host, vault);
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
    pub fn config_path(&self, path: &str) -> Result<crate::rules::ConfigPath, H::Error> {
        Ok(self.host.current_rules()?.rules.config_path(path))
    }

    pub fn check_block(&self, path: &str, upload: bool) -> Result<(), H::Error> {
        let selection = self.select(path, false)?;
        if !selection.included
            || (!upload && !selection.accept_remote)
            || matches!(
                self.config_path(path)?,
                crate::rules::ConfigPath::Disabled | crate::rules::ConfigPath::Private
            )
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
use crate::SessionStore;
use crate::{
    application::protocol::Work,
    operations::{Attachment, PullMode},
    push::adapter::Policy,
    scheduler::PushResult,
};

pub(in crate::application) enum Drain {
    Transfer(Work),
    Replica(crate::operations::FileVersion),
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
    let upload = matches!(work, Drain::Transfer(Work::Push { .. }));
    let phase = if upload { "push" } else { "pull" };
    socket.require_protocol(SyncProtocol::V3)?;
    let policy = if let Drain::Replica(version) = work {
        // A cold replica has no in-memory replay state. It cannot finish
        // a v2 installation or merge without authorizing local mutations.
        let policy = bound.files_at(&files, version, phase)?;
        if bound.store.has_write_journals().await? {
            return Err(R::invalid(crate::application::runtime::PENDING_CHANGES));
        }
        policy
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
    // Keep every collector scoped to the negotiated socket and this drain.
    let scheduled = upload || matches!(work, Drain::Transfer(Work::Pull(PullMode::Scheduled)));
    let read_only = matches!(work, Drain::Replica(_));
    let mut blocks = bound.blocks(host, vault);
    if scheduled || read_only {
        blocks.batches = Some(Default::default());
    }
    let queue = Queue {
        read_only,
        schedule: scheduled.then_some(&engine.core.scheduler.schedule),
        events: engine.event_gate(),
        blocks,
        store: &bound.store,
        selection: policy.selection(),
        check: &check,
        report: &|progress| engine.report_progress(run.progress(), activity, progress),
    };
    let scan = async || {
        crate::operations::queue_scan(files.clone())?
            .await
            .map(drop)
    };
    match work {
        Drain::Transfer(Work::Push {
            generation,
            priority,
        }) => {
            return queue
                .push_with_scan(priority, || policy.should_yield(generation), scan)
                .await;
        }
        Drain::Transfer(Work::Pull(PullMode::Recover(ids))) => {
            queue.pull_with_scan(Some(ids), scan).await?
        }
        Drain::Transfer(Work::Pull(PullMode::Scheduled)) => {
            queue.pull_with_scan(None, scan).await?;
            check()?;
            if !engine.core.scheduler.schedule.borrow().pull_paused()
                && engine.core.pending_config(&files)?
            {
                let rules = files.current_rules()?;
                engine
                    .core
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
