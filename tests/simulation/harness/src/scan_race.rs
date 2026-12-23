//! Interrupt one real reconcile future. Only the disk edit is synchronous.
//! A submitted notification must wait behind the scan's local queue ticket.
use super::*;
use local_snapshot::Disk;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ScanActivity {
    pub reached: Option<ScanStage>,
    pub notifications: usize,
    pub matched_listing: bool,
    pub upserts: usize,
    pub deletes: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScanStage {
    Listing,
    NextPage,
    Reading,
    ReadComplete,
    BeforeCommit,
    AfterCommit,
}

impl ScanStage {
    fn boundary(self) -> Boundary {
        match self {
            Self::Listing => Boundary::Listing,
            Self::NextPage => Boundary::NextPage,
            Self::Reading => Boundary::Reading,
            Self::ReadComplete => Boundary::ReadComplete,
            Self::BeforeCommit => Boundary::BeforeLocalCommit,
            Self::AfterCommit => Boundary::AfterLocalCommit,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Watcher {
    Concurrent,
    Delayed,
    Missed,
    Duplicate,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ScanEnd {
    Complete,
    Cancel,
    Restart,
}

#[derive(Clone, Copy)]
pub enum ScanEdit<'a> {
    Create(&'a str, &'a [u8]),
    Save(&'a str, &'a [u8]),
    SameStat(&'a str, &'a [u8]),
    /// Rename an existing temporary file over the destination.
    Replace(&'a str, &'a str),
    /// Delete and reuse a name before the watcher reports the create.
    Recreate(&'a str, &'a [u8]),
    Rename(&'a str, &'a str),
    Delete(&'a str),
}

impl<'a> ScanEdit<'a> {
    fn path(self) -> &'a str {
        match self {
            Self::Create(path, _)
            | Self::Save(path, _)
            | Self::SameStat(path, _)
            | Self::Replace(_, path)
            | Self::Recreate(path, _)
            | Self::Delete(path)
            | Self::Rename(_, path) => path,
        }
    }

    fn included(self, device: &Device) -> bool {
        device.included(self.path())
            || matches!(self, Self::Rename(from, _) if device.included(from))
    }

    pub(super) async fn apply(self, device: &Device) -> Result<()> {
        let vault = &device.vault;
        match self {
            Self::Create(path, bytes) => {
                if vault.files.borrow().contains_key(path) {
                    return Err(format!("create would overwrite {path}").into());
                }
                vault.put(path, bytes.to_vec());
            }
            Self::Save(path, bytes) => {
                vault.file(path)?;
                vault.put(path, bytes.to_vec());
            }
            Self::SameStat(path, bytes) => vault.save_same_stat(path, bytes)?,
            Self::Replace(temp, path) => vault.replace_from(temp, path)?,
            Self::Recreate(path, bytes) => {
                vault.remove(path).await?;
                vault.put(path, bytes.to_vec());
            }
            Self::Rename(from, to) => vault.rename(from, to).await?,
            Self::Delete(path) => vault.remove(path).await?,
        }
        Ok(())
    }

    async fn notify(self, device: &Device) -> Result<LocalSnapshot> {
        let path = self.path();
        let source = match self {
            Self::Rename(from, _) => Some(from),
            _ => None,
        };
        let untracked =
            !device.store.tracked(path) && !source.is_some_and(|from| device.store.tracked(from));
        let result = match self {
            Self::Create(..) | Self::Recreate(..) => device.observe(path, Change::Create).await,
            Self::Save(..) | Self::SameStat(..) | Self::Replace(..) => {
                device.observe(path, Change::Modify).await
            }
            Self::Rename(from, _) => device.observe_rename(from, path).await.map(drop),
            Self::Delete(_) => device.observe(path, Change::Delete).await,
        };
        // An ignored event is valid only when the scan or an earlier
        // notification already accounts for this edit.
        let queued = match result {
            Ok(()) => true,
            Err(Error::IgnoredEdit) => false,
            Err(error) => return Err(error),
        };
        let state = LocalSnapshot::read(device)?;
        let disk = Disk::read(device);
        if let Some(from) = source {
            disk.check_path(&state, from)?;
        }
        // A possible offline move may wait for a scan to assign an ID.
        // Require evidence for this exact path and digest.
        if !(queued && untracked && !device.store.tracked(path) && disk.deferred(path)) {
            disk.check_path(&state, path)?;
        }
        Ok(state)
    }
}

impl World {
    /// Inject one edit into a local scan with no concurrent transfers.
    /// Returns the index after the scan stops, *before* any watcher can
    /// repair it. No retry, push or recovery scan is added by the driver.
    pub fn during_scan(
        &mut self,
        peer: usize,
        stage: ScanStage,
        edit: ScanEdit<'_>,
        watcher: Watcher,
        end: ScanEnd,
    ) -> Result<LocalSnapshot> {
        self.during_scan_traced(
            peer,
            stage,
            edit,
            watcher,
            end,
            &mut ScanActivity::default(),
        )
    }

    /// Keep evidence of the last boundary even if a later check fails.
    pub fn during_scan_traced(
        &mut self,
        peer: usize,
        stage: ScanStage,
        edit: ScanEdit<'_>,
        watcher: Watcher,
        end: ScanEnd,
        activity: &mut ScanActivity,
    ) -> Result<LocalSnapshot> {
        *activity = ScanActivity::default();
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        let before = Disk::read(device);
        let records = device.store.checked_records()?;
        let cursor = device.store.cursor_value();
        let included = edit.included(device);
        let submitted = included && matches!(watcher, Watcher::Concurrent | Watcher::Duplicate);
        let (stopped, first) = self.clock.run(async {
            let mut scan = Box::pin(device.scan());
            device.until(stage.boundary(), scan.as_mut()).await?;
            activity.reached = Some(stage);
            let paused = device.store.checked_records()?;
            if stage == ScanStage::AfterCommit {
                before.check_batch(
                    &LocalSnapshot::from_records(records)?,
                    &LocalSnapshot::from_records(paused.clone())?,
                )?;
            } else if paused != records {
                return Err("scan changed the store before its first commit".into());
            }
            edit.apply(device).await?;
            let mut notification = std::pin::pin!(edit.notify(device));
            if submitted
                && let std::task::Poll::Ready(result) = futures_util::poll!(&mut notification)
            {
                result?;
                return Err("watcher did not wait for the active scan".into());
            }
            if end == ScanEnd::Complete {
                scan.await?;
            } else {
                drop(scan);
            }
            let durable = device.store.checked_records()?;
            if end != ScanEnd::Complete && durable != paused {
                return Err("cancelled scan changed pending work".into());
            }
            let state = LocalSnapshot::from_records(durable)?;
            activity.upserts = state.upserts().count();
            activity.deletes = state.deletes().len();
            activity.matched_listing = before.check(&state).is_ok();
            if end == ScanEnd::Complete && !activity.matched_listing {
                // An invalidated read can rebuild the listing.
                Disk::read(device).check(&state)?;
            }
            let first = if submitted && end != ScanEnd::Restart {
                let recorded = notification.await?;
                activity.notifications += 1;
                Some(recorded)
            } else {
                None
            };
            Ok::<_, Error>((state, first))
        })?;
        if end == ScanEnd::Restart {
            // The old session loses its queued event. A delayed or duplicate
            // notification may still reach the new session after reopening.
            let durable = device.store.checked_records()?;
            let files = self.files(peer);
            self.reopen(peer)?;
            if self.files(peer) != files || self.devices[peer].store.checked_records()? != durable {
                return Err("restart changed files or pending work".into());
            }
        }
        let device = &self.devices[peer];
        if included && matches!(watcher, Watcher::Delayed | Watcher::Duplicate) {
            let late = self.clock.run(edit.notify(device))?;
            activity.notifications += 1;
            if let Some(first) = first {
                first.check_duplicate(&late)?;
            }
        }
        if device.store.cursor_value() != cursor {
            return Err("local scan advanced the sync cursor".into());
        }
        sync_simulation_host::admission::checked(device)?;
        Ok(stopped)
    }
}
