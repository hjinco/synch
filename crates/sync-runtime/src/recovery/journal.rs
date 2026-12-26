use super::ReplayOutcome;
use super::host::{Files, Host, Intent, Stored};
use crate::execution::coordinator::{Coordinator, Guard, Resources, Store, retry};
use sync_resources::memory::Reservation as _;

/// Acquire before loading the first ciphertext. Retries reload under the same
/// budget, and dropping a suspended replay releases it.
struct Reservation<'a, H: Host>(Files<'a, H>);

impl<H: Host> Drop for Reservation<'_, H> {
    fn drop(&mut self) {
        self.0.reservation.release();
    }
}

struct LockedJournal<'a, H: Host> {
    files: &'a Files<'a, H>,
    stored: Stored<H::Bytes>,
    _guard: Guard,
}

enum Discovery<'a, H: Host> {
    Gone,
    Excluded,
    Ready(Box<LockedJournal<'a, H>>),
}

impl<H: Host> Reservation<'_, H> {
    async fn discover<'a>(
        &'a self,
        id: &str,
        coordinator: &Coordinator,
        owners: &impl Store<Error = H::Error>,
    ) -> Result<Discovery<'a, H>, H::Error> {
        let host = self.0.host;
        let watch = coordinator.watch();
        let Some(stored) = host.journal(id).await? else {
            return Ok(Discovery::Gone);
        };
        if stored.intent.entry_id() != id {
            return Err(H::invalid("Journal entry does not match its storage key."));
        }
        let (path, local_path) = match &stored.intent {
            Intent::Download(intent) => (&intent.path, intent.local_path.as_ref()),
            Intent::Merge(intent) => (&intent.path, None),
        };
        if host.excluded(path).await? {
            return Ok(Discovery::Excluded);
        }
        let resources = Resources {
            entries: vec![id.to_owned()],
            paths: std::iter::once(path).chain(local_path).cloned().collect(),
        };
        let guard = watch.request(resources).resolve(owners).await?;
        Ok(Discovery::Ready(Box::new(LockedJournal {
            files: &self.0,
            stored,
            _guard: guard,
        })))
    }
}

impl<H: Host> LockedJournal<'_, H> {
    async fn replay(self) -> Result<bool, H::Error> {
        let stage = match &self.stored.intent {
            // Host captures own their entire staging namespace. A legacy
            // create temp file with the same ID does not belong to them.
            Intent::Download(intent) if intent.captured_hash.is_none() => {
                Some(intent.journal_id.clone())
            }
            _ => None,
        };
        let id = self.stored.intent.entry_id().to_owned();
        match self.files.replay(self.stored).await? {
            ReplayOutcome::Deferred => return Ok(false),
            ReplayOutcome::Resolved => {}
        }
        let host = self.files.host;
        if let Some(stage) = stage {
            host.for_write()?.discard_staged(&stage).await?;
        }
        host.for_write()?.remove_journal(&id).await?;
        Ok(true)
    }
}

/// Retry only discovery. Once replay starts, an error can follow a partial
/// write. Keep its durable intent for a subsequent pass. An excluded intent
/// also stays on disk and prevents caching the pass as complete.
pub async fn recover<H: Host>(
    coordinator: &Coordinator,
    owners: &impl Store<Error = H::Error>,
    host: &H,
) -> Result<bool, H::Error> {
    host.for_write()?.restore_files().await?;
    let mut deferred = std::collections::HashSet::new();
    for id in host.journal_ids().await? {
        let reservation = Reservation(Files {
            host,
            reservation: host.reserve_exclusive().await?,
        });
        let discovery = retry(
            async || reservation.discover(&id, coordinator, owners).await,
            |error| owners.changed(error),
        )
        .await?;
        let resolved = match discovery {
            Discovery::Gone => true,
            Discovery::Excluded => false,
            // Keep the download/merge executor off every scan and sync future's
            // stack. Allocate it only when this vault has an intent to replay.
            Discovery::Ready(journal) => Box::pin(journal.replay()).await?,
        };
        if !resolved {
            deferred.insert(id);
        }
    }
    let complete = deferred.is_empty();
    coordinator.deferred_recovery(deferred);
    Ok(complete)
}
