//! Inspect the simulated disk and store before releasing the local queue.
//! Verification must not schedule a scan or transfer.
use super::{Change, Decision, Device, Result};
use std::cell::OnceCell;
use sync_runtime::Operation;

pub(super) struct Edit {
    path: String,
    removal: bool,
    owner: OnceCell<Option<String>>,
}

impl Edit {
    pub(super) fn new(path: &str, change: &Change) -> Self {
        let (path, removal) = match change {
            Change::Rename {
                old_path,
                has_file: false,
                ..
            } => (old_path.as_str(), true),
            Change::Delete => (path, true),
            _ => (path, false),
        };
        Self {
            path: path.to_owned(),
            removal,
            owner: OnceCell::new(),
        }
    }

    // A pull may change the owner while the watcher waits for admission.
    // Keep an absent owner distinct from a missing observation.
    pub(super) fn capture_locked_owner(&self, device: &Device) {
        self.owner
            .set(device.store.local_owner(&self.path))
            .expect("one snapshot per watcher decision");
    }

    fn previous_owner(&self) -> Result<Option<&String>> {
        self.owner
            .get()
            .map(Option::as_ref)
            .ok_or_else(|| format!("missing locked observation for {}", self.path).into())
    }

    pub(super) fn verify(&self, device: &Device, decision: Decision) -> Result<()> {
        let path = self.path.as_str();
        match decision {
            Decision::DraftRemoved | Decision::UntrackedDelete if !self.removal => {
                return Err(format!("{decision:?} for a file write at {path}").into());
            }
            Decision::AlreadyRecorded if self.removal => {
                return Err(format!("unexpected write result for removal at {path}").into());
            }
            Decision::DraftRemoved
            | Decision::UntrackedDelete
            | Decision::AlreadyRecorded
            | Decision::Queued
            | Decision::QueuedAndRescan => (),
            Decision::Rescan if !self.removal => {
                let file = device.vault.file(path)?;
                if device.awaiting_scan(path, &crate::digest(&file.bytes)) {
                    return Ok(());
                }
                return Err(format!("missing rescan for {path}").into());
            }
            // The journal must still describe the dispatched bytes. The
            // file model checks the newer save after receipt processing.
            Decision::Pending | Decision::UploadSave => {
                let uploading = device.store.unconfirmed_upload(path).is_some();
                let legacy = decision == Decision::Pending
                    && device
                        .store
                        .local_state(path)
                        .and_then(|s| s.dirty)
                        .is_some_and(|edit| edit.v3.is_none() && !edit.queued_v2());
                if uploading || legacy {
                    return Ok(());
                }
                return Err(format!("{decision:?} without an outstanding upload at {path}").into());
            }
            Decision::Rescan
            | Decision::Suppressed
            | Decision::Deferred
            | Decision::Excluded
            | Decision::NotApplicable => return Ok(()),
        }
        if self.removal {
            self.verify_removal(device, decision)
        } else {
            self.verify_write(device, decision)
        }
    }

    fn verify_removal(&self, device: &Device, decision: Decision) -> Result<()> {
        let path = self.path.as_str();
        if device.store.tracked(path) || device.vault.files.borrow().contains_key(path) {
            return Err(format!("{decision:?} left a live file at {path}").into());
        }
        if let Some(id) = self.previous_owner()? {
            let expected = match decision {
                Decision::DraftRemoved => !device.store.contains_entry(id),
                Decision::Queued => device.store.has_pending_edit(id, Operation::Delete),
                _ => false,
            };
            if !expected {
                return Err(
                    format!("{decision:?} disagrees with deletion journal at {path}").into(),
                );
            }
        }
        Ok(())
    }

    fn verify_write(&self, device: &Device, decision: Decision) -> Result<()> {
        let path = self.path.as_str();
        let queued = decision != Decision::AlreadyRecorded;
        let file = device.vault.file(path)?;
        let owner = self.previous_owner()?;
        if !queued && owner.is_none() {
            return Err(format!("no previous owner for {path}").into());
        }
        let state = device
            .store
            .local_state(path)
            .ok_or_else(|| format!("{decision:?} without an owner at {path}"))?;
        let hash = crate::digest(&file.bytes);
        let stat = file.stat();
        let recorded = (queued || owner == Some(&state.entry_id))
            && state.local.as_ref().is_some_and(|row| {
                !row.deleted
                    && row.path.as_deref() == Some(path)
                    && row.hash.as_ref() == Some(&hash)
                    && row.local_mtime == Some(stat.mtime)
                    && row.local_size == Some(stat.size)
            });
        let durable = match state.dirty {
            Some(edit) => {
                device
                    .store
                    .has_pending_edit(&state.entry_id, Operation::Upsert)
                    && edit.op == Operation::Upsert
                    && edit.hash.as_ref() == Some(&hash)
                    && edit.base_revision == state.base.revision
            }
            None => {
                !queued
                    && !state.base.deleted
                    && state.base.path.as_deref() == Some(path)
                    && state.base.hash.as_ref() == Some(&hash)
            }
        };
        if !recorded || !durable {
            return Err(format!("{decision:?} disagrees with disk or journal at {path}").into());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Config, Environment, Link, RemoteKind, Simulation};

    fn simulation() -> Result<Simulation> {
        Simulation::new(
            Config {
                environment: Environment {
                    links: vec![Link {
                        upload: 1000,
                        download: 1000,
                        ..Default::default()
                    }],
                    disk_bytes_per_second: 1000,
                    ..Default::default()
                },
                concurrency: 2,
                readers: 2,
                batch_size: 4,
                memory_mib: 64,
                file_rules: Default::default(),
            },
            RemoteKind::Memory,
        )
    }

    #[test]
    fn waiting_watcher_sees_the_owner_after_path_admission() -> Result<()> {
        use super::super::{EventHost, LocalHost};
        use crate::control::Boundary;
        use std::pin::pin;

        let simulation = simulation()?;
        let clock = simulation.controlled_clock(|ready| ready[0]);
        let d = simulation.join()?;
        let path = "note.md";
        let attachment = d.attachment().unwrap();
        // Enter below the serial watcher queue to model a competing writer
        // holding the same path, as a pull does during installation.
        let watch =
            |change| EventHost::observe(&d, &attachment, path.into(), change, None, &|| Ok(()));
        clock.run(async {
            d.vault.put(path, b"first".to_vec());
            let mut create = pin!(watch(Change::Create));
            d.until(Boundary::BeforeLocalCommit, create.as_mut())
                .await?;
            let mut modify = pin!(watch(Change::Modify));
            assert!(futures_util::poll!(&mut modify).is_pending());
            assert_eq!(create.await?.decision, Decision::Queued);
            let owner = d.store.local_owner(path).unwrap();
            assert_eq!(modify.await?.decision, Decision::AlreadyRecorded);
            assert_eq!(d.store.local_owner(path), Some(owner.clone()));

            d.vault.files.borrow_mut().remove(path);
            let mut delete = pin!(watch(Change::Delete));
            d.until(Boundary::BeforeLocalCommit, delete.as_mut())
                .await?;
            let mut duplicate = pin!(watch(Change::Delete));
            assert!(futures_util::poll!(&mut duplicate).is_pending());
            assert_eq!(delete.await?.decision, Decision::DraftRemoved);
            assert_eq!(duplicate.await?.decision, Decision::UntrackedDelete);
            assert!(!d.store.contains_entry(&owner));
            Ok(())
        })
    }

    #[test]
    fn watcher_decisions_need_independent_disk_and_journal_evidence() -> Result<()> {
        let simulation = simulation()?;
        let clock = simulation.controlled_clock(|ready| ready[0]);
        let d = simulation.join()?;
        let path = "note.md";
        let observe = |change| clock.run(d.observe_decision(path, change));
        let verify = |decision| {
            let edit = Edit::new(path, &Change::Modify);
            edit.capture_locked_owner(&d);
            edit.verify(&d, decision)
        };
        d.vault.put(path, b"first".to_vec());
        assert!(verify(Decision::AlreadyRecorded).is_err());
        assert!(verify(Decision::Rescan).is_err());
        let delayed = Edit::new(path, &Change::Modify);
        delayed.capture_locked_owner(&d);
        assert_eq!(observe(Change::Create)?, Decision::Queued);
        // The final state alone cannot prove that the watcher found a file.
        assert!(delayed.verify(&d, Decision::AlreadyRecorded).is_err());
        verify(Decision::AlreadyRecorded)?;
        assert!(verify(Decision::UploadSave).is_err());
        assert!(verify(Decision::Pending).is_err());
        d.vault.put(path, b"first".to_vec());
        assert!(verify(Decision::AlreadyRecorded).is_err());
        assert_eq!(observe(Change::Modify)?, Decision::AlreadyRecorded);
        d.vault.save_same_stat(path, b"other")?;
        assert!(verify(Decision::AlreadyRecorded).is_err());
        assert!(verify(Decision::Queued).is_err());
        assert_eq!(observe(Change::Modify)?, Decision::Queued);
        d.vault.files.borrow_mut().remove(path);
        let delete = Edit::new(path, &Change::Delete);
        delete.capture_locked_owner(&d);
        assert!(delete.verify(&d, Decision::UntrackedDelete).is_err());
        assert_eq!(observe(Change::Delete)?, Decision::DraftRemoved);
        assert_eq!(observe(Change::Delete)?, Decision::UntrackedDelete);
        Ok(())
    }
}
