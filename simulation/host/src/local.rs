#[cfg(feature = "correctness")]
mod verification;
#[cfg(feature = "correctness")]
use crate::replay::events::{Status, Work};
use crate::{Device, Error, Result, device::vault_id, store::Store};
use std::rc::Rc;
use sync_content::v3::{Metadata, Revision};
use sync_protocol::realtime::SyncProtocol;
use sync_resources::memory::ContentReservation;
use sync_runtime::{
    VAULT_KEY_VERSION,
    execution::{coordinator::Store as _, mutation::Writer},
    local::{
        Paths,
        events::{
            self, Change, Content, Decision, Events, FileRead, Observer, Outcome,
            dispatch::{Inspection, Kind, Rename, Source},
        },
        reconcile::{FileSource, Listed, Options, Scan},
    },
    ports::SessionFiles,
    runtime::activity,
    session::{
        self, Attachment, FileSelection, LocalHost, ScanResult,
        events::{EventHost, QueuedEvent},
    },
};
use sync_vault_store::{self as store, Op, Pending, Row, Stat, read};

pub struct Local {
    device: Device,
    path: String,
    #[cfg(feature = "correctness")]
    expected: Option<Rc<verification::Edit>>,
}

impl Writer for Local {
    type Error = Error;
    fn invalid(message: &str) -> Error {
        message.into()
    }
    fn uuid(&self) -> Result<String> {
        Ok(self.device.next_id().to_string())
    }
    fn now(&self) -> f64 {
        self.device.clock.now().floor() + 1.
    }
    fn local_protocol(&self) -> Option<SyncProtocol> {
        Some(SyncProtocol::V3)
    }
    async fn seal_draft(&self, revision: Revision, metadata: &Metadata) -> Result<String> {
        self.device
            .cipher
            .v3(vault_id(), VAULT_KEY_VERSION)
            .seal_revision(revision, metadata)
            .await
            .map_err(|e| e.into_host(|m| m.into()))
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: sync_content::Context<'_>,
    ) -> Result<String> {
        self.device
            .cipher
            .encrypt_metadata(
                &sync_content::Metadata {
                    path: path.into(),
                    hash: hash.map(str::to_owned),
                },
                &context,
            )
            .await
            .map_err(|e| e.into_host(|m| m.into()))
    }
}

impl Paths for Local {
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a == b)
    }
    async fn decrypt(&self, pending: &Pending) -> Result<String> {
        self.device
            .cipher
            .decrypt_metadata(
                &pending.encrypted_metadata,
                &pending.context().ok_or("Invalid pending revision")?,
            )
            .await
            .map(|metadata| metadata.path)
            .map_err(|e| e.into_host(|m| m.into()))
    }
}

impl Events for Local {
    fn unresolved(pending: events::Unresolved) -> Error {
        Error::Unresolved(pending)
    }
    async fn upload_vault(&self) -> Result<Option<sync_content::v3::Id>> {
        Ok(Some(vault_id()))
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>> {
        store::local_at(&self.device.store, path).await
    }
    async fn query<Q: read::Read>(&self, query: Q) -> Result<Q::Output> {
        store::query(&self.device.store, query).await
    }
    async fn commit(&self, op: Op) -> Result<()> {
        #[cfg(feature = "correctness")]
        self.device
            .faults()
            .pause(crate::control::Boundary::BeforeLocalCommit)
            .await;
        store::run(&self.device.store, op)
            .await?
            .then_some(())
            .ok_or_else(|| self.device.store.stale())?;
        #[cfg(feature = "correctness")]
        self.device
            .faults()
            .pause(crate::control::Boundary::AfterLocalCommit)
            .await;
        Ok(())
    }
}

impl Observer for Local {
    type Reservation = (u64, ContentReservation<Vec<u8>, Error>);
    #[cfg(feature = "correctness")]
    fn before_record(&self) {
        if let Some(edit) = &self.expected {
            edit.capture_locked_owner(&self.device);
        }
    }
    #[cfg(feature = "correctness")]
    fn scan_pending(&self) -> bool {
        self.device.session.engine.scan_pending()
    }
    async fn reserve(&self, minimum: f64) -> Result<Self::Reservation> {
        let size = self
            .device
            .vault
            .stat(&self.path)
            .await
            .map_or(0., |s| s.size);
        let limit = size.max(minimum) as u64;
        Ok((limit, self.device.budget.request_bounded(limit).await?))
    }
    async fn read_file(&self, reservation: &Self::Reservation) -> Result<FileRead> {
        let vault = &self.device.vault;
        let Some(stat) = vault.stat(&self.path).await else {
            return Err(self.device.store.stale());
        };
        if stat.size > reservation.0 as f64 {
            return Ok(FileRead::Grow {
                required: stat.size,
            });
        }
        let Some(bytes) = vault.read_listed(&self.path, stat).await? else {
            return Err(self.device.store.stale());
        };
        Ok(FileRead::Ready(Content {
            hash: self.device.clock.hash(&bytes),
            stat: Some(stat),
        }))
    }
}

pub struct Listing {
    #[cfg(feature = "correctness")]
    deferred: Option<String>,
    local: Local,
    files: Vec<(String, Stat)>,
}

impl Device {
    fn listing(&self) -> Listing {
        let files = self
            .vault
            .files
            .borrow()
            .iter()
            .map(|(path, file)| (path.clone(), file.stat()))
            .collect();
        Listing {
            #[cfg(feature = "correctness")]
            deferred: self.deferred.clone(),
            local: Local {
                device: self.clone(),
                path: String::new(),
                #[cfg(feature = "correctness")]
                expected: None,
            },
            files,
        }
    }

    #[cfg(feature = "correctness")]
    pub async fn scan_deferring(&self, path: &str) -> Result<ScanResult> {
        let mut device = self.clone();
        device.deferred = Some(path.to_owned());
        device.run_scan().await
    }

    pub async fn scan(&self) -> Result<ScanResult> {
        self.scan_with_lookup(true).await
    }

    pub async fn scan_with_lookup(&self, lookup: bool) -> Result<ScanResult> {
        let mut device = self.clone();
        device.lookup = lookup;
        device.run_scan().await
    }

    async fn run_scan(self) -> Result<ScanResult> {
        #[cfg(feature = "correctness")]
        let op = self.clock.started(Work::Scan);
        let result = match session::queue_scan(self.clone()) {
            Ok(scan) => scan.await,
            Err(e) => Err(e),
        };
        if result.is_ok() {
            self.session.startup_scan.set(false);
        }
        #[cfg(feature = "correctness")]
        if let Some(op) = op {
            op.result(&result, |scan| Status::Scanned {
                scanned: scan.files_scanned,
                upserts: scan.files_queued_for_upsert,
                deletes: scan.files_queued_for_delete,
            });
        }
        result
    }

    pub async fn observe(&self, path: &str, change: Change) -> Result<()> {
        self.observe_change(path, change).await.map(drop)
    }

    pub async fn observe_change(&self, path: &str, change: Change) -> Result<bool> {
        let decision = self.observe_decision(path, change).await?;
        match decision {
            Decision::Suppressed | Decision::Deferred | Decision::NotApplicable => {
                Err(Error::IgnoredEdit(decision))
            }
            decision => Ok(decision.schedules_work()),
        }
    }

    pub async fn observe_decision(&self, path: &str, change: Change) -> Result<Decision> {
        #[cfg(feature = "correctness")]
        let op = self.clock.started(Work::Watch((&change).into()));
        let result = self.submit_change(path, change).await;
        #[cfg(feature = "correctness")]
        if let Some(op) = op {
            op.result(&result, |decision| match decision {
                Decision::Excluded => Status::Excluded,
                Decision::UntrackedDelete | Decision::DraftRemoved => Status::UntrackedDelete,
                Decision::Suppressed | Decision::Deferred | Decision::NotApplicable => {
                    Status::Failed(crate::replay::events::Problem::IgnoredEdit)
                }
                _ => Status::Complete,
            });
        }
        result
    }

    async fn submit_change(&self, path: &str, mut change: Change) -> Result<Decision> {
        // Check both ends of a move. Moving outside the selection can still
        // remove a tracked source without granting access to the destination.
        let rules = &self.session.selection.rules;
        if let Change::Rename {
            old_path,
            from_included,
            has_file,
        } = &mut change
        {
            *from_included &= rules.included(old_path);
            *has_file &= rules.included(path);
            if !*from_included && !*has_file {
                return Ok(Decision::Excluded);
            }
        } else if !rules.included(path) {
            return Ok(Decision::Excluded);
        }
        let event = WatchEvent {
            path,
            change,
            #[cfg(feature = "correctness")]
            received: (&self.clock, self.clock.now()),
        };
        Ok(session::events::submit_detailed(self.clone(), event)?
            .await?
            .map_or(Decision::NotApplicable, |outcome| outcome.decision))
    }
}

impl session::RulesHost for Device {
    type Error = Error;
    fn current_rules(&self) -> Result<Rc<FileSelection>> {
        Ok(self.session.selection.clone())
    }
    fn changed(&self) -> Error {
        "File rules changed".into()
    }
    fn store_changed(&self, _: &str) -> Error {
        "Vault attachment changed".into()
    }
    async fn restore(&self, _: Option<Vec<String>>) -> Result<usize> {
        Ok(0)
    }
}

impl SessionFiles for Device {
    type Resolver = ();
    fn resolver(&self) -> Option<()> {
        None
    }
    async fn resolve(_: (), path: &str) -> Result<String> {
        Ok(path.into())
    }
}

impl LocalHost for Device {
    type FileStore = Store;
    fn attachment(&self) -> Option<Attachment<Store>> {
        self.session.engine.attached()
    }
    async fn replay_files(&self, _: &Attachment<Store>) -> Result<()> {
        // The virtual vault supports atomic writes and has no v2 journals.
        Ok(())
    }
    fn invalid(message: &'static str) -> Error {
        message.into()
    }
    async fn local_activity<T>(&self, work: impl AsyncFnOnce() -> Result<T>) -> Result<T> {
        self.session
            .engine
            .activity(self, activity::Kind::Local, async |_| work().await)
            .await
    }
    fn scanning(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn deleted(&self, _: Vec<String>) -> Result<()> {
        Ok(())
    }
}

impl session::ScanHost for Device {
    type Listing = Listing;
    fn prepare_listing(&self, _: Store) -> Result<(Options, impl AsyncFn() -> Result<Listing>)> {
        Ok((
            Options::new(self.lookup, false, false, Some(self.config.readers as f64)),
            async || Ok(self.listing()),
        ))
    }
    fn stale_listing(&self, error: &Error) -> bool {
        matches!(error, Error::StaleListing)
    }
}

struct WatchEvent<'a> {
    #[cfg(feature = "correctness")]
    received: (&'a crate::clock::Clock, f64),
    path: &'a str,
    change: Change,
}

impl Source for WatchEvent<'_> {
    type File = ();
    type Error = Error;
    #[cfg(feature = "correctness")]
    fn elapsed_ms(&self) -> f64 {
        let (clock, at) = self.received;
        clock.now() - at
    }
    fn current(&self) -> Result<bool> {
        Ok(true)
    }
    fn kind(&self) -> Result<Kind> {
        Ok(match self.change {
            Change::Create => Kind::Create,
            Change::Modify => Kind::Modify,
            Change::Delete => Kind::Delete,
            Change::Rename { .. } => Kind::Rename,
        })
    }
    fn path(&self) -> Result<String> {
        Ok(self.path.into())
    }
    fn file(&self) {}
    fn rename(&self) -> Result<Rename<()>> {
        let Change::Rename {
            old_path,
            from_included,
            has_file,
        } = &self.change
        else {
            return Err("Expected a rename".into());
        };
        Ok(Rename {
            old_path: old_path.clone(),
            from_included: *from_included,
            file: has_file.then_some(()),
        })
    }
    async fn inspect(&self) -> Result<Inspection<()>> {
        unreachable!("explicit file event")
    }
}

impl EventHost for Device {
    type File = ();
    async fn observe(
        &self,
        attachment: &Attachment<Store>,
        path: String,
        change: Change,
        _: Option<()>,
        check: &dyn Fn() -> Result<()>,
    ) -> Result<Outcome> {
        #[cfg(feature = "correctness")]
        let expected = Rc::new(verification::Edit::new(&path, &change));
        let local = Local {
            device: self.clone(),
            path: path.clone(),
            #[cfg(feature = "correctness")]
            expected: Some(expected.clone()),
        };
        let outcome = attachment
            .observe(
                self.session.engine.event_gate(),
                path,
                change,
                check,
                |store| Ok((store, local, false)),
            )
            .await?;
        #[cfg(feature = "correctness")]
        expected.verify(self, outcome.decision)?;
        Ok(outcome)
    }
    fn record(&self, _: &QueuedEvent<'_>) -> Result<()> {
        Ok(())
    }
    fn notify(&self) -> Result<()> {
        if self.session.watching.get() {
            self.session.engine.local_changed(self)?;
        }
        Ok(())
    }
    #[cfg(feature = "correctness")]
    fn notify_note_edit(&self, elapsed_ms: f64) -> Result<()> {
        if self.session.watching.get() {
            self.session.engine.note_edited(self, elapsed_ms)?;
        }
        Ok(())
    }
}

impl Scan for Listing {
    type Error = Error;
    type Local = Local;
    type Budget = ();
    fn local(&self) -> &Self::Local {
        &self.local
    }
    #[cfg(feature = "correctness")]
    fn can_hash(&self, file: &Listed) -> bool {
        self.deferred.as_deref() != Some(&file.path)
    }
    fn budget(&self) {}
    fn stale(&self) -> Error {
        Error::StaleListing
    }
    fn file_count(&self, source: FileSource) -> Result<usize> {
        Ok(if source == FileSource::Config {
            0
        } else {
            self.files.len()
        })
    }
    async fn files(&self, _: FileSource, offset: usize, count: usize) -> Result<Vec<Listed>> {
        // One indexed metadata page, with no file bodies.
        #[cfg(feature = "correctness")]
        self.local
            .device
            .clock
            .1
            .pause(if offset == 0 {
                crate::control::Boundary::Listing
            } else {
                crate::control::Boundary::NextPage
            })
            .await;
        self.local.device.clock.stat().await;
        self.local.device.stats().borrow_mut().list_pages += 1;
        Ok(self
            .files
            .iter()
            .enumerate()
            .skip(offset)
            .take(count)
            .map(|(handle, (path, stat))| Listed {
                handle,
                path: path.clone(),
                stat: *stat,
            })
            .collect())
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>> {
        Ok(self
            .files
            .binary_search_by(|(p, _)| p.as_str().cmp(path))
            .ok()
            .map(|handle| Listed {
                handle,
                path: path.into(),
                stat: self.files[handle].1,
            }))
    }
    async fn hidden(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn hash(&self, _: &(), file: &Listed) -> Result<String> {
        let device = &self.local.device;
        let size = file.stat.size as u64;
        let mut admission = device.clock.queue(crate::trace::Kind::HashAdmission);
        let _grant = admission.check(device.budget.request_hash(size).await)?;
        admission.start();
        admission.complete(0);
        let start = device.clock.now();
        let bytes = device
            .vault
            .read_listed(&file.path, file.stat)
            .await?
            .ok_or_else(|| self.stale())?;
        // The host has accepted this immutable read. A later save can
        // race hashing without causing a second filesystem check.
        #[cfg(feature = "correctness")]
        device
            .faults()
            .pause(crate::control::Boundary::ReadComplete)
            .await;
        let end = device.clock.now();
        device
            .budget
            .scan_completed(start, end, size, end - start, 0.);
        Ok(device.clock.hash(&bytes))
    }
}
