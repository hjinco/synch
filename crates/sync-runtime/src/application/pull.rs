//! One selection snapshot serves reconnect checks and every kind of pull.
//! Store reads, policy decisions and payload slots belong to the attachment.
//! The platform supplies file access, storage primitives and socket messages.
#![allow(async_fn_in_trait)]
use super::{SessionFiles, SyncRuntime, TransferHost};
use crate::{
    SessionStore,
    coordinator::Coordinator,
    mutation::Context,
    operations::FileOperation,
    pull::{self, *},
    scheduler::connection::{Host as Connection, Socket},
};
use sync_vault_store::{self as store, read};

pub trait PullStore: SessionStore {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error>;
    async fn lookup(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, Self::Error>;

    async fn save(&self, files: &[Marker]) -> Result<(), Self::Error>;
    /// Save only the marker. V3 verifies the installed path against its
    /// base before a move, including when v2 installed the source.
    async fn save_selection(&self, files: &[Marker]) -> Result<(), Self::Error> {
        self.save(files).await
    }
    async fn remove(&self, ids: &[String]) -> Result<(), Self::Error>;
}

pub struct PullFiles<R: TransferHost> {
    pub store: R::Store,
    pub policy: FileOperation<R>,
    selection: SelectionCheck<(u64, u32)>,
}
impl<R: SessionFiles> PullFiles<R> {
    fn new(store: R::Store, policy: FileOperation<R>) -> Self {
        let selection = policy.selection();
        Self {
            store,
            policy,
            selection,
        }
    }
}
impl<R: SessionFiles> PathFilter for PullFiles<R> {
    type Error = <R as Connection>::Error;
    async fn excluded(&self, path: &str) -> Result<bool, Self::Error> {
        let exclusion = if self.policy.host.storage_excluded(path).await? {
            crate::rules::Exclusion::Storage(true)
        } else {
            self.policy.excluded(path).await?
        };
        Ok(self.selection.excluded(exclusion))
    }
    fn exceeds_max_file_size(&self, size_bytes: u64) -> Result<bool, Self::Error> {
        self.policy.exceeds_max_file_size(size_bytes)
    }
}
impl<R: SessionFiles<Store: PullStore>> SelectionStore for PullFiles<R> {
    async fn markers(&self) -> Result<Vec<Marker>, Self::Error> {
        self.store.markers().await
    }
    fn needs_scan(&self) -> bool {
        self.selection.needs_scan()
    }
    fn remember(&self, pending: bool) {
        self.selection.remember(pending)
    }
}

impl<S: Socket, T: PullStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn newly_included<
        R: SessionFiles<Store = T, Socket = S> + Connection<Error = S::Error>,
    >(
        &self,
        host: &R,
    ) -> Result<bool, S::Error> {
        let attachment = self.attached();
        let version = self.core.file_version();
        let included = self
            .core
            .newly_included(host, async || {
                let Some(attachment) = attachment.as_ref() else {
                    return Ok(false);
                };
                let policy = attachment.files_at(host, version, "pull")?;
                has_newly_included_files(&PullFiles::new(attachment.store.clone(), policy)).await
            })
            .await?;
        version.check_host(host, "pull")?;
        Ok(included)
    }
}

pub trait PullPlatform: Sized {
    type Error;
    type Store: PullStore<Error = Self::Error>;
    type Run: SessionFiles<Store = Self::Store> + Connection<Error = Self::Error>;
    type Content: payload::Host<Error = Self::Error>;
    type Target: Apply<Error = Self::Error, Content = Self::Content>;
    fn socket(&self) -> &<Self::Run as Connection>::Socket;
    fn options(&self) -> Options;
    async fn authorize(&self) -> Result<String, Self::Error>;
    async fn list(&self, request: &Request) -> Result<Page, Self::Error>;
    async fn metadata(
        &self,
        envelope: &str,
        context: &Context<'_>,
    ) -> Result<Metadata, Self::Error>;
    fn content(
        &self,
        files: &PullFiles<Self::Run>,
        vault: String,
    ) -> Result<Self::Content, Self::Error>;
    async fn recover(
        &self,
        files: &PullFiles<Self::Run>,
        state: &Coordinator,
    ) -> Result<(), Self::Error>;
    fn local_events(
        &self,
        files: &PullFiles<Self::Run>,
    ) -> Result<impl crate::local::events::Events<Error = Self::Error>, Self::Error>;
    fn target(
        &self,
        files: &PullFiles<Self::Run>,
        content: payload::PreparedSlot<Self::Content>,
    ) -> Self::Target;
    async fn hidden(&self, path: &str) -> Result<bool, Self::Error>;
    async fn same(&self, a: &str, b: &str) -> Result<bool, Self::Error>;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    fn local_time(&self) -> Result<crate::rules::LocalTime, Self::Error>;
    fn utc_time(timestamp: f64) -> Result<crate::rules::LocalTime, Self::Error>;
    fn conflict_policy(&self) -> Result<Option<String>, Self::Error>;
    fn rollback(&self, event: Rollback<'_>) -> Result<(), Self::Error>;
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), Self::Error>;
    fn skipped(&self, _path: &str, _reason: &str) -> Result<(), Self::Error> {
        Ok(())
    }
    fn behind(&self) -> Self::Error;
    fn waiting(&self, ids: &[String]) -> Self::Error;
    fn stale(&self) -> Self::Error;
    fn local_failure(&self, run: &Self::Run, error: &Self::Error) -> LocalFailure;
    fn changed_paths(&self, error: &Self::Error) -> Result<Vec<String>, Self::Error>;
    fn queued(&self, run: &Self::Run) -> Result<(), Self::Error>;
}

pub struct PullWorkspace<P: PullPlatform> {
    io: P,
    files: PullFiles<P::Run>,
    activity: u64,
    content: PullContent<P::Content>,
}
impl<P: PullPlatform> PullWorkspace<P> {
    fn target(&self, slot: usize) -> Result<P::Target, P::Error> {
        Ok(self.io.target(&self.files, self.payloads()?.prepared(slot)))
    }
    pub fn open(
        io: P,
        store: P::Store,
        policy: FileOperation<P::Run>,
        activity: u64,
    ) -> (Self, Options) {
        let mut options = io.options();
        options.selection = policy.tracks_deferred();
        (
            Self {
                io,
                files: PullFiles::new(store, policy),
                activity,
                content: Default::default(),
            },
            options,
        )
    }
}
impl<P: PullPlatform> PathFilter for PullWorkspace<P> {
    type Error = P::Error;
    async fn excluded(&self, path: &str) -> Result<bool, P::Error> {
        self.files.excluded(path).await
    }
    fn exceeds_max_file_size(&self, size_bytes: u64) -> Result<bool, P::Error> {
        self.files.exceeds_max_file_size(size_bytes)
    }
}
impl<P: PullPlatform> SelectionStore for PullWorkspace<P> {
    async fn markers(&self) -> Result<Vec<Marker>, P::Error> {
        self.files.markers().await
    }
    fn needs_scan(&self) -> bool {
        self.files.needs_scan()
    }
    fn remember(&self, pending: bool) {
        self.files.remember(pending)
    }
}
impl<P: PullPlatform> Lookup for PullWorkspace<P> {
    fn invalid(message: &str) -> P::Error {
        <P::Content as payload::Host>::invalid(message)
    }
    async fn lookup_markers(&self, ids: &[String]) -> Result<Vec<Option<Marker>>, P::Error> {
        self.files.store.lookup(ids).await
    }
}
impl<P: PullPlatform> QueryStore for PullWorkspace<P> {
    async fn local_at(&self, path: &str) -> Result<Option<store::Row>, P::Error> {
        store::local_at(self.files.store.tables(), path)
            .await
            .map_err(Into::into)
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output, P::Error> {
        store::query(self.files.store.tables(), q)
            .await
            .map_err(Into::into)
    }
}
impl<P: PullPlatform> Store for PullWorkspace<P> {
    async fn cursor(&self) -> Result<u64, P::Error> {
        self.files.store.cursor().await
    }
    async fn checkpoint(&self, cursor: u64) -> Result<(), P::Error> {
        self.files.store.checkpoint(cursor).await
    }
    async fn save_markers(&self, files: &[Marker]) -> Result<(), P::Error> {
        self.files.store.save(files).await
    }
    async fn remove_markers(&self, ids: &[String]) -> Result<(), P::Error> {
        self.files.store.remove(ids).await
    }
    async fn recover(&self, state: &Coordinator, _: Check<'_, P::Error>) -> Result<(), P::Error> {
        self.io.recover(&self.files, state).await
    }
}
impl<P: PullPlatform> ContentSource for PullWorkspace<P> {
    type Host = P::Content;
    fn content_state(&self) -> &PullContent<P::Content> {
        &self.content
    }
    fn open_content(&self, vault: String) -> Result<P::Content, P::Error> {
        self.io.content(&self.files, vault)
    }
}
impl<P: PullPlatform> Listing for PullWorkspace<P> {
    async fn authorize(&self) -> Result<(), P::Error> {
        // Recovery may have suspended while the original session closed.
        self.io.socket().negotiated()?;
        self.content.authorize(self.io.authorize().await?)
    }
    async fn list(&self, request: &Request) -> Result<Page, P::Error> {
        self.io.list(request).await
    }
    async fn decrypt(&self, state: &State) -> Result<Metadata, P::Error> {
        self.io
            .metadata(&state.encrypted_metadata, &state.context())
            .await
    }
    async fn progress(&self, p: &Progress) -> Result<(), P::Error> {
        let run = &self.files.policy.host;
        run.runtime()
            .report_progress(run.progress(), self.activity, *p)
    }
    fn changed(&self) -> Result<(), P::Error> {
        self.files.policy.host.notify_blocked()
    }
    fn behind(&self) -> P::Error {
        self.io.behind()
    }
    fn waiting(&self, ids: &[String]) -> P::Error {
        self.io.waiting(ids)
    }
}
impl<P: PullPlatform> Planning for PullWorkspace<P> {
    async fn hidden(&self, path: &str) -> Result<bool, P::Error> {
        self.io.hidden(path).await
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool, P::Error> {
        self.io.same(a, b).await
    }
    async fn exists(&self, path: &str) -> Result<bool, P::Error> {
        self.io.exists(path).await
    }
    fn local_time(&self) -> Result<crate::rules::LocalTime, P::Error> {
        self.io.local_time()
    }
    fn rollback(&self, event: Rollback<'_>) -> Result<(), P::Error> {
        self.io.rollback(event)
    }
    fn skipped(&self, path: &str, reason: &str) -> Result<(), P::Error> {
        self.io.skipped(path, reason)
    }
    fn allowed(&self, path: &str, deleted: bool) -> Result<bool, P::Error> {
        Ok(self.files.policy.select(path, deleted)?.accept_remote)
    }
    fn managed(&self, path: &str) -> Result<bool, P::Error> {
        Ok(self.files.policy.select(path, false)?.prefer_remote)
    }
    async fn pending_metadata(&self, p: &Pending) -> Result<Metadata, P::Error> {
        let context = p
            .context()
            .ok_or_else(|| Self::invalid("Invalid pending revision"))?;
        self.io.metadata(&p.encrypted_metadata, &context).await
    }
}
impl<P: PullPlatform> Preparation for PullWorkspace<P> {
    fn utc_time(timestamp: f64) -> Result<crate::rules::LocalTime, P::Error> {
        P::utc_time(timestamp)
    }

    async fn copy_kind(
        &self,
        slot: usize,
        path: &str,
        check: Check<'_, P::Error>,
    ) -> Result<Option<crate::recovery::PathKind>, P::Error> {
        use crate::recovery::host::FileIo;
        self.target(slot)?.recovery_host(check)?.kind(path).await
    }

    fn local_events(
        &self,
    ) -> Result<impl crate::local::events::Events<Error = P::Error>, P::Error> {
        self.io.local_events(&self.files)
    }
    fn local_queued(&self) -> Result<(), P::Error> {
        self.io.queued(&self.files.policy.host)
    }
    fn local_failure(&self, error: &P::Error) -> LocalFailure {
        self.io.local_failure(&self.files.policy.host, error)
    }
    fn stale(&self) -> P::Error {
        self.io.stale()
    }
    fn policy(&self) -> Result<crate::conflict::Policy, P::Error> {
        Ok(crate::conflict::conflict_policy(
            self.io.conflict_policy()?.as_deref().unwrap_or_default(),
        ))
    }
}
impl<P: PullPlatform> Workspace for PullWorkspace<P> {
    async fn apply(
        &self,
        slot: usize,
        app: &Application,
        check: Check<'_, P::Error>,
    ) -> Result<AppliedFiles, ApplyFailure<P::Error>> {
        let target = self.target(slot).map_err(ApplyFailure::BeforeWrite)?;
        pull::execute(&target, app, check).await
    }
    fn changed_paths(&self, error: &P::Error) -> Result<Vec<String>, P::Error> {
        self.io.changed_paths(error)
    }
    fn failed(&self, file: &FileEvent, reason: &str) -> Result<(), P::Error> {
        self.io.failed(file, reason)
    }
}
