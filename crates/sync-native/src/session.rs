//! A single native vault session drives the same application runtime as Wasm.
#[cfg(synch_adaptive_e2e)]
pub(crate) mod adaptive_e2e;
mod blocks;
mod content;
mod lifecycle;
mod local;
mod manifest;
#[cfg(test)]
mod metrics_tests;
mod pull;
mod push;
mod recovery;
mod watch;
use crate::{
    Error, LocalTasks, MappedCrypto, Result, access::Access, socket::Socket, store::Store,
    vault::Vault,
};
use futures_util::future::{AbortHandle, Abortable};
use recovery::RecoverySource;
use std::{cell::RefCell, ops::Deref, rc::Rc};
use sync_resources::memory::{AdmissionMetrics, ByteBudget};
use sync_runtime::{
    SyncRuntime,
    application::{self, LiveSession, activity},
    crypto::Cipher,
    operations::{self, FileOperation, FileSelection},
    scheduler::{self, connection},
};
use zeroize::Zeroizing;
type Crypto = MappedCrypto<Error>;
type Policy = FileOperation<Run>;
fn invalid(s: &str) -> Error {
    Error::Local(s.into())
}
fn cipher_error(e: sync_runtime::crypto::Error<Error>) -> Error {
    match e {
        sync_runtime::crypto::Error::Format(m) => Error::Local(m),
        sync_runtime::crypto::Error::Host(e) => e,
    }
}
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| Error::Local(e.to_string()))?
}

/// Dropping an async task does not stop a blocking worker. Keep the only
/// strong reference in the caller and check it between successive reads.
async fn blocking_read<T: Send + 'static>(
    work: impl FnOnce(&dyn Fn() -> Result<()>) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (reader, job) = start_read(work);
    let result = job.await.map_err(|e| Error::Local(e.to_string()))?;
    drop(reader);
    result
}

async fn blocking_read_held<T: Send + 'static>(
    tasks: &LocalTasks<Error>,
    hold: sync_resources::memory::Hold,
    work: impl FnOnce(&dyn Fn() -> Result<()>) -> Result<T> + Send + 'static,
) -> Result<T> {
    let (reader, job) = start_read(work);
    let result = hold
        .until(job, |job| tasks.spawn(job))
        .await
        .map_err(|e| Error::Local(e.to_string()))?;
    drop(reader);
    result
}

fn start_read<T: Send + 'static>(
    work: impl FnOnce(&dyn Fn() -> Result<()>) -> Result<T> + Send + 'static,
) -> (std::sync::Arc<()>, tokio::task::JoinHandle<Result<T>>) {
    let reader = std::sync::Arc::new(());
    let active = std::sync::Arc::downgrade(&reader);
    let job = tokio::task::spawn_blocking(move || {
        work(&|| {
            if active.strong_count() == 0 {
                return Err(Error::closed());
            }
            Ok(())
        })
    });
    (reader, job)
}

#[cfg(test)]
#[tokio::test]
async fn dropping_a_read_stops_its_worker_at_the_next_check() {
    use tokio::sync::oneshot;
    let (started, ready) = oneshot::channel();
    let (resume, paused) = oneshot::channel();
    let (observed, result) = oneshot::channel();
    let mut read = Box::pin(blocking_read(move |check| {
        check()?;
        started.send(()).unwrap();
        paused.blocking_recv().unwrap();
        observed.send(check().is_err()).unwrap();
        Ok(())
    }));
    tokio::select! {
        done = &mut read => panic!("reader exited before cancellation: {done:?}"),
        r = ready => r.unwrap(),
    }
    drop(read);
    resume.send(()).unwrap();
    assert!(result.await.unwrap());
}
#[derive(Default)]
pub struct Cancellation(tokio::sync::watch::Sender<bool>);
impl connection::Abort for Cancellation {
    type Signal = tokio::sync::watch::Receiver<bool>;
    fn signal(&self) -> Self::Signal {
        self.0.subscribe()
    }
    fn abort(&self) {
        self.0.send_replace(true);
    }
}
/// Optional platform callbacks for clients that control when background work begins.
pub trait SessionObserver {
    fn defer(&self) -> bool;
    fn connected(&self, policy: sync_runtime::realtime::Policy, cursor: u64);
    fn file(&self, path: &str, status: sync_runtime::FileStatus<'_>);
    fn accepted(&self, entry_id: &str, cursor: u64);
    fn conflict(&self);
}

pub struct Session {
    observer: Option<Rc<dyn SessionObserver>>,
    pub engine: Rc<SyncRuntime<Socket, Store>>,
    vault: Vault,
    store: Store,
    access: Rc<Access>,
    cipher: Rc<Cipher<Crypto>>,
    selection: Rc<FileSelection>,
    live: Rc<LiveSession<Socket, Cancellation, LocalTasks<Error>, Vec<u8>>>,
    tasks: LocalTasks<Error>,
    terminal: tokio::sync::watch::Sender<Option<Error>>,
    last_error: RefCell<Option<Error>>,
    watcher: RefCell<Option<notify::RecommendedWatcher>>,
}
#[derive(Clone)]
pub struct Run(Rc<Session>);
impl Deref for Run {
    type Target = Session;
    fn deref(&self) -> &Session {
        &self.0
    }
}
impl Run {
    /// Opt in once per shared budget, immediately before the measured work.
    pub fn enable_admission_metrics(&self) {
        self.live.budget.enable_metrics();
    }

    pub fn admission_metrics(&self) -> Option<AdmissionMetrics> {
        self.live.budget.metrics()
    }

    pub async fn open(
        store: Store,
        access: Access,
        key: Zeroizing<Vec<u8>>,
        tasks: LocalTasks<Error>,
    ) -> Result<Self> {
        #[cfg(synch_adaptive_e2e)]
        return adaptive_e2e::open(store, access, key, tasks).await;
        #[cfg(not(synch_adaptive_e2e))]
        Self::open_with_options(store, access, key, tasks, Default::default(), None).await
    }

    pub async fn open_with_options(
        store: Store,
        access: Access,
        key: Zeroizing<Vec<u8>>,
        tasks: LocalTasks<Error>,
        file_rules: sync_runtime::rules::FileRules,
        observer: Option<Rc<dyn SessionObserver>>,
    ) -> Result<Self> {
        Self::open_with_budget(
            store,
            access,
            key,
            tasks,
            file_rules,
            observer,
            ByteBudget::for_sync(
                sync_resources::memory::ResourceProfile::Cli,
                Default::default(),
                invalid,
            )?,
        )
        .await
    }

    /// Borrow the caller's admission queue and limits. All other resources,
    /// including cancellation and keys, belong to this session.
    pub async fn open_with_budget(
        store: Store,
        access: Access,
        key: Zeroizing<Vec<u8>>,
        tasks: LocalTasks<Error>,
        file_rules: sync_runtime::rules::FileRules,
        observer: Option<Rc<dyn SessionObserver>>,
        budget: ByteBudget<Vec<u8>, Error>,
    ) -> Result<Self> {
        if key.len() != 32 {
            return Err(invalid("Invalid vault key"));
        }
        let live = LiveSession::open(budget, tasks.clone())?;
        let mut vault = store.vault()?;
        std::sync::Arc::make_mut(&mut vault.rules).file_rules = file_rules;
        vault.recover_writes()?;
        let selection = Rc::new(FileSelection::new((*vault.rules).clone()));
        let run = Self(Rc::new(Session {
            observer,
            engine: Default::default(),
            vault,
            store: store.clone(),
            access: Rc::new(access.with_tasks(tasks.clone())),
            cipher: Rc::new(Cipher::new(
                MappedCrypto(|e| Error::Local(e.to_string())),
                key,
            )),
            selection,
            live,
            tasks,
            terminal: Default::default(),
            last_error: Default::default(),
            watcher: Default::default(),
        }));
        run.engine
            .attach_vault(
                store,
                Default::default(),
                Ok(run.access.vault.clone()),
                &run,
                false,
                || false,
            )
            .await?;
        Ok(run)
    }
    fn spawn(&self, work: impl Future<Output = Result<()>> + 'static) {
        let weak = Rc::downgrade(&self.0);
        self.tasks.spawn(async move {
            if let Err(e) = work.await
                && let Some(s) = weak.upgrade()
            {
                eprintln!("{e}");
                s.last_error.replace(Some(e));
            }
        });
    }
}
impl activity::Host<Store> for Run {
    type Error = Error;
    async fn counts(&self, s: &Store) -> Result<sync_vault_store::Progress> {
        Ok(s.progress()?.0)
    }
    fn publish(&self, snapshot: activity::Snapshot) -> Result<()> {
        if self.watcher.borrow().is_some()
            && let activity::Snapshot::Transfer {
                direction,
                progress,
            } = snapshot
            && progress.total_known
            && progress.total_entries > 0
            && (progress.completed_entries == 0
                || progress.completed_entries == progress.total_entries)
        {
            println!(
                "{direction:?}: {}/{} entries",
                progress.completed_entries, progress.total_entries
            );
        }
        Ok(())
    }
}
impl application::SessionFiles for Run {
    async fn storage_excluded(&self, path: &str) -> Result<bool> {
        self.vault.excluded(path)
    }
    type Resolver = ();
    fn resolver(&self) -> Option<()> {
        None
    } // CLI rules have no user-defined folder aliases.
    async fn resolve(_: (), path: &str) -> Result<String> {
        Ok(path.into())
    }
}
