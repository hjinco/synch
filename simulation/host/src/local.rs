use crate::{Device, Result, device::vault_id, digest};
use sync_content::v3::{Metadata, Revision};
use sync_runtime::{
    VAULT_KEY_VERSION,
    coordinator::Store as _,
    local::{
        Paths,
        events::{self, Change, Content, Events, FileRead, Observation, Observer, Outcome},
    },
    memory::ContentReservation,
    mutation::{self, Writer},
    realtime::SyncProtocol,
    reconcile::{FileSource, Listed, Options, Scan, ScanRules, Summary},
    rules::Exclusion,
};
use sync_vault_io::Writer as _;
use sync_vault_store::{self as store, Op, Pending, Row, Stat, read};

struct Local<'a> {
    device: &'a Device,
    path: &'a str,
}

impl Writer for Local<'_> {
    type Error = String;
    fn invalid(message: &str) -> String {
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
            .map_err(|e| e.into_host(str::to_owned))
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: mutation::Context<'_>,
    ) -> Result<String> {
        self.device
            .cipher
            .encrypt_metadata(
                &mutation::Metadata {
                    path: path.into(),
                    hash: hash.map(str::to_owned),
                },
                &context,
            )
            .await
            .map_err(|e| e.into_host(str::to_owned))
    }
}

impl Paths for Local<'_> {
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
            .map_err(|e| e.into_host(str::to_owned))
    }
}

impl Events for Local<'_> {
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
        store::run(&self.device.store, op)
            .await?
            .then_some(())
            .ok_or_else(|| self.device.store.stale())
    }
}

impl Observer for Local<'_> {
    type Reservation = (u64, ContentReservation<Vec<u8>, String>);
    #[cfg(feature = "correctness")]
    fn scan_pending(&self) -> bool {
        self.device.startup_scan.get()
    }
    async fn reserve(&self, minimum: f64) -> Result<Self::Reservation> {
        let size = self
            .device
            .vault
            .stat(self.path)
            .await
            .map_or(0., |s| s.size);
        let limit = size.max(minimum) as u64;
        Ok((limit, self.device.budget.request_bounded(limit).await?))
    }
    async fn read_file(&self, reservation: &Self::Reservation) -> Result<FileRead> {
        let vault = &self.device.vault;
        let Some(stat) = vault.stat(self.path).await else {
            return Err(self.device.store.stale());
        };
        if stat.size > reservation.0 as f64 {
            return Ok(FileRead::Grow {
                required: stat.size,
            });
        }
        let Some(bytes) = vault.read_listed(self.path, stat).await else {
            return Err(self.device.store.stale());
        };
        Ok(FileRead::Ready(Content {
            hash: digest(&bytes),
            stat: Some(stat),
        }))
    }
}

pub(crate) const STALE_LISTING: &str = "Stale listing";

struct Listing<'a> {
    #[cfg(test)]
    deferred: Option<String>,
    local: Local<'a>,
    files: Vec<(String, Stat)>,
}

impl Device {
    fn listing(&self) -> Listing<'_> {
        let files = self
            .vault
            .files
            .borrow()
            .iter()
            .map(|(path, file)| (path.clone(), file.stat()))
            .collect();
        Listing {
            #[cfg(test)]
            deferred: None,
            local: Local {
                device: self,
                path: "",
            },
            files,
        }
    }

    #[cfg(test)]
    pub(crate) async fn scan_deferring(&self, path: &str) -> Result<Summary> {
        self.session
            .scan(
                async || {
                    let mut listing = self.listing();
                    listing.deferred = Some(path.to_owned());
                    Ok(listing)
                },
                |error| error == STALE_LISTING,
                self,
                Options::new(true, false, false, None),
            )
            .await
    }

    pub async fn scan(&self) -> Result<Summary> {
        self.scan_with_lookup(true).await
    }

    pub(crate) async fn scan_with_lookup(&self, lookup: bool) -> Result<Summary> {
        let summary = self
            .session
            .scan(
                async || Ok(self.listing()),
                |error| error == STALE_LISTING,
                self,
                Options::new(lookup, false, false, Some(self.config.readers as f64)),
            )
            .await?;
        #[cfg(feature = "correctness")]
        self.startup_scan.set(false);
        Ok(summary)
    }

    pub async fn observe(&self, path: &str, change: Change) -> Result<()> {
        let outcome = events::observe(
            self.session.coordinator.clone(),
            self.store.clone(),
            Local { device: self, path },
            path.into(),
            change,
            Observation {
                local_only: false,
                gate: &self.session.events,
                check: &|| Ok(()),
            },
        )
        .await?;
        // Deleting a never-published file cancels its local draft.
        if matches!(outcome, Outcome::Skipped("untracked-delete")) {
            return Ok(());
        }
        if !matches!(outcome, Outcome::Queued { .. }) {
            return Err("Local edit was ignored".into());
        }
        self.session.saved(path);
        Ok(())
    }
}

impl ScanRules<String> for Device {
    fn included(&self, path: &str) -> Result<bool> {
        Ok(!self.vault.protected(path)?)
    }
    fn device(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn excluded_alias(&self, _: &str) -> Result<Exclusion> {
        Ok(Exclusion::Rule(false))
    }
}

impl<'a> Scan for Listing<'a> {
    type Error = String;
    type Local = Local<'a>;
    type Budget = ();
    fn local(&self) -> &Self::Local {
        &self.local
    }
    #[cfg(test)]
    fn can_hash(&self, file: &Listed) -> bool {
        self.deferred.as_deref() != Some(&file.path)
    }
    fn budget(&self) {}
    fn stale(&self) -> String {
        STALE_LISTING.into()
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
        #[cfg(all(test, feature = "correctness"))]
        self.local
            .device
            .clock
            .1
            .pause(crate::harness::Boundary::Listing)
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
        let device = self.local.device;
        let size = file.stat.size as u64;
        let _grant = device.budget.request_hash(size).await?;
        let start = device.clock.now();
        let bytes = device
            .vault
            .read_listed(&file.path, file.stat)
            .await
            .ok_or_else(|| self.stale())?;
        let end = device.clock.now();
        device
            .budget
            .scan_completed(start, end, size, end - start, 0.);
        Ok(digest(&bytes))
    }
}
