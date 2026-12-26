//! Recover downloaded content from staged bytes or the verified base cache.
use super::*;
use sync_content::blob::{StoredBytes, WholeV2Sizes};

struct DownloadJournal<B> {
    intent: RefCell<DownloadIntent>,
    source: Option<B>,
    target: Option<B>,
    pending: Option<String>,
    replacement: RefCell<Option<B>>,
}

type DownloadReplay<'a, H> = ReplayFile<'a, H, DownloadJournal<<H as Hash>::Bytes>>;

pub(super) async fn run<H: Host>(
    files: Files<'_, H>,
    entries: EntryState,
    intent: DownloadIntent,
    source: Option<H::Bytes>,
    target: Option<H::Bytes>,
) -> Result<ReplayOutcome, H::Error> {
    let pending = entries.pending.as_ref().map(|p| p.mutation_id.clone());
    let Some(run) = entries.download(intent.metadata()) else {
        return Ok(ReplayOutcome::Resolved);
    };
    let io = DownloadReplay {
        files,
        base: intent.base(),
        disk: RefCell::new(None),
        journal: DownloadJournal {
            intent: RefCell::new(intent),
            source,
            target,
            pending,
            replacement: RefCell::new(None),
        },
    };
    replay_download(&io, &io.base, run).await
}

impl<H: Host> RepairFile<H> for DownloadReplay<'_, H> {
    fn backup_target(&self, path: &str) -> (String, String, f64) {
        let intent = self.journal.intent.borrow();
        (intent.entry_id.clone(), path.into(), intent.created_at)
    }
    async fn replacement(&self) -> Result<H::Bytes, H::Error> {
        self.journal
            .replacement
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing recovered content"))
    }
}

impl<H: Host> DownloadReplay<'_, H> {
    async fn read_blob(
        &self,
        blob: &Blob,
        ciphertext: Option<H::Bytes>,
    ) -> Result<H::Bytes, H::Error> {
        let files = &self.files;
        if let Some(ciphertext) = ciphertext {
            let stored = StoredBytes(ciphertext.len() as u64);
            files
                .reservation
                .retain(WholeV2Sizes::journal_read_working_bytes(stored).0)?;
            return read_staged(files, ciphertext, &blob.blob_id, &blob.hash).await;
        }
        read_verified(
            files,
            &blob.blob_id,
            &blob.hash,
            async |id| {
                let Some((_, cached)) = files.host.cached(id).await? else {
                    return Err(H::invalid(
                        "Cannot recover download: cached content is missing.",
                    ));
                };
                let stored = StoredBytes(cached.len() as u64);
                files
                    .reservation
                    .retain(WholeV2Sizes::download_working_bytes(stored).0)?;
                Ok(cached)
            },
            "Cannot recover download: content hash mismatch.",
        )
        .await
    }
}

impl<H: Host> DownloadIo for DownloadReplay<'_, H> {
    async fn disk(&self, path: &str) -> Result<Option<String>, H::Error> {
        if self.journal.intent.borrow().captured_hash.is_some() {
            return self.files.read_hash(path).await;
        }
        let disk = self.files.read_file(path).await?;
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn moved(&self) -> Result<bool, H::Error> {
        let displaced = self.journal.intent.borrow().displaced.clone();
        match displaced {
            Some(displaced) => self.files.host.exists(&displaced.path).await,
            None => Ok(false),
        }
    }
    async fn other_owner(&self, path: &str) -> Result<bool, H::Error> {
        let owner = self.files.host.local_at(path).await?;
        Ok(owner.is_some_and(|owner| owner.entry_id != self.base.entry_id))
    }
    async fn inspect(&self, path: &str, restore: bool, check: bool) -> Result<Repair, H::Error> {
        let intent = self.journal.intent.borrow().clone();
        if intent.captured_hash.is_some() {
            // Host recovery has already settled the physical move. Only an
            // exact match may finish the database commit. Even a prefix of
            // the remote bytes can be an independent user save.
            return Ok(Repair::IndependentEdit);
        }

        let desired = if restore {
            intent.source.is_some()
        } else {
            true
        };
        let received = self
            .read_blob(&intent.target, self.journal.target.clone())
            .await?;
        let previous = match &intent.source {
            Some(source) => self.read_blob(source, self.journal.source.clone()).await?,
            None => H::Bytes::from_vec(Vec::new()),
        };
        let replacement = if restore {
            previous.clone()
        } else {
            received.clone()
        };
        *self.journal.replacement.borrow_mut() = Some(replacement.clone());
        let disk = self.disk.borrow().clone();
        if check {
            let partial = disk.as_ref().is_some_and(|(_, disk)| {
                sync_vault_io::matches_partial_write(disk, &previous, &received)
            });
            if !partial {
                return Ok(Repair::IndependentEdit);
            }
        }
        // Decode text only after the partial-write check has ruled out an independent edit.
        let compare = match &disk {
            Some((_, disk)) if desired => {
                sync_vault_io::can_replace_text(self.files.host, path, disk, &replacement)?
            }
            _ => false,
        };
        Ok(if rules::supports_text_replacement(path) && compare {
            Repair::CompareText
        } else if desired {
            Repair::Create
        } else {
            Repair::Remove
        })
    }
    async fn displace(&self, path: &str, restore: bool) -> Result<(), H::Error> {
        let host = self.files.host;
        let mut intent = self.journal.intent.borrow().clone();
        let at = host.local_time(intent.created_at)?;
        let backup = rules::available_conflict_copy(path, at, &(), async |candidate: &str| {
            host.exists(candidate).await
        })
        .await?;
        intent.displaced = Some(Displaced {
            path: backup.clone(),
            restore_previous: restore,
        });
        host.for_write()?
            .put_journal(&Stored {
                intent: Intent::Download(intent.clone()),
                source: self.journal.source.clone(),
                target: self.journal.target.clone(),
            })
            .await?;
        *self.journal.intent.borrow_mut() = intent.clone();
        host.for_write()?.rename(path, &backup).await?;
        host.conflict(&Conflict {
            entry_id: &intent.entry_id,
            op: Operation::Upsert,
            reason: "local_pending_mutation",
            original_path: path,
            conflict_path: &backup,
        })
    }
    async fn create_disk(&self, path: &str) -> Result<(), H::Error> {
        let replacement = self.replacement().await?;
        let journal = self.journal.intent.borrow().journal_id.clone();
        if !self
            .files
            .host
            .for_write()?
            .write_if_absent(path, &replacement, &journal)
            .await?
        {
            return Err(self.files.host.changed(vec![path.into()]));
        }
        Ok(())
    }
    async fn discard_stage(&self) -> Result<(), H::Error> {
        let journal = self.journal.intent.borrow().journal_id.clone();
        self.files.host.for_write()?.discard_staged(&journal).await
    }
    async fn cache(&self) -> Result<(), H::Error> {
        let intent = self.journal.intent.borrow().clone();
        let Some(target) = self.journal.target.clone() else {
            return Ok(());
        };
        self.files
            .host
            .for_write()?
            .cache(
                &intent.target.blob_id,
                &intent.target.hash,
                &target,
                &intent.entry_id,
            )
            .await
    }
    async fn clear(&self) -> Result<(), H::Error> {
        match &self.journal.pending {
            Some(mutation) => {
                self.files
                    .host
                    .for_write()?
                    .run(Op::ClearMutation(mutation.clone()))
                    .await
            }
            None => Ok(()),
        }
    }
}
