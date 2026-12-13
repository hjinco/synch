use super::*;

use super::merge::save_merge;

fn update<H: Host>(update: Update) -> Result<Reconcile, H::Error> {
    serde_json::to_value(update)
        .and_then(serde_json::from_value)
        .map_err(|_| H::invalid("Invalid sync update"))
}

async fn verified<H: BlobIo>(
    host: &H,
    ciphertext: &H::Bytes,
    blob_id: &str,
    hash: &str,
    error: &str,
) -> Result<H::Bytes, H::Error> {
    let content = blob::decrypt(host.cipher(), ciphertext, blob_id, Some(hash), H::invalid).await?;
    let (_, bytes) = content
        .verify(|bytes| host.hash(bytes), || H::invalid(error))
        .await?;
    Ok(bytes)
}

/// Staged ciphertext from a journal, authenticated and verified.
async fn read_staged<H: BlobIo>(
    host: &H,
    ciphertext: &H::Bytes,
    blob_id: &str,
    hash: &str,
) -> Result<H::Bytes, H::Error> {
    verified(
        host,
        ciphertext,
        blob_id,
        hash,
        "Interrupted write has an invalid content hash.",
    )
    .await
}

async fn read_base64<H: BlobIo>(
    host: &H,
    ciphertext: &str,
    blob_id: &str,
    hash: &str,
) -> Result<H::Bytes, H::Error> {
    let bytes = STANDARD
        .decode(ciphertext)
        .map_err(|_| H::invalid("Interrupted write has invalid ciphertext."))?;
    read_staged(host, &H::Bytes::from_vec(bytes), blob_id, hash).await
}

pub(crate) async fn preserve_merge<H: Host>(
    host: &H,
    reservation: H::Reservation,
    intent: &MergeIntent,
    bytes: H::Bytes,
) -> Result<bool, H::Error> {
    save_merge(host, intent, false).await?;
    let hash = &intent.mutation.hash;
    let replay = MergeReplay::new(
        host,
        reservation,
        intent.clone(),
        Some((hash.clone(), bytes)),
    );
    let source = replay.source(&intent.path).await?;
    crate::recovery::preserve(&replay, &replay.base, &intent.path, hash, source).await
}

pub(super) struct ReplayFile<'a, H: Host, I> {
    files: Files<'a, H>,
    base: Row,
    disk: RefCell<Option<(String, H::Bytes)>>,
    journal: I,
}

struct DownloadJournal<B> {
    intent: RefCell<DownloadIntent>,
    source: Option<B>,
    target: Option<B>,
    pending: Option<String>,
    replacement: RefCell<Option<B>>,
}

pub(super) struct MergeJournal<B> {
    intent: MergeIntent,
    merged: RefCell<Option<(String, B)>>,
}

type DownloadReplay<'a, H> = ReplayFile<'a, H, DownloadJournal<<H as Hash>::Bytes>>;
pub(super) type MergeReplay<'a, H> = ReplayFile<'a, H, MergeJournal<<H as Hash>::Bytes>>;

impl<'a, H: Host> MergeReplay<'a, H> {
    /// `prepared` is the merge pull just computed, when it has one.
    pub(super) fn new(
        host: &'a H,
        reservation: H::Reservation,
        intent: MergeIntent,
        prepared: Option<(String, H::Bytes)>,
    ) -> Self {
        let base = intent.base();
        Self {
            files: Files { host, reservation },
            base,
            disk: RefCell::new(None),
            journal: MergeJournal {
                intent,
                merged: RefCell::new(prepared),
            },
        }
    }

    async fn read_merged(&self) -> Result<(String, H::Bytes), H::Error> {
        if let Some(merged) = self.journal.merged.borrow().clone() {
            return Ok(merged);
        }
        let staged = self
            .journal
            .intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let m = &self.journal.intent.mutation;
        let bytes = read_base64(
            self.files.host,
            &staged.merged_ciphertext,
            &m.blob_id,
            &m.hash,
        )
        .await?;
        let merged = (m.hash.clone(), bytes);
        *self.journal.merged.borrow_mut() = Some(merged.clone());
        Ok(merged)
    }
}

impl<H: Host, I> ReplayFile<'_, H, I> {
    fn disk_bytes(&self) -> Result<(String, H::Bytes), H::Error> {
        self.disk
            .borrow()
            .clone()
            .ok_or_else(|| H::invalid("Missing original file during write recovery."))
    }
}

impl<H: Host, I> Writer for ReplayFile<'_, H, I> {
    type Error = H::Error;
    fn invalid(message: &str) -> H::Error {
        H::invalid(message)
    }
    fn uuid(&self) -> Result<String, H::Error> {
        self.files.host.uuid()
    }
    fn now(&self) -> f64 {
        self.files.host.now()
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, H::Error> {
        let metadata = Metadata {
            path: path.into(),
            hash: hash.map(Into::into),
        };
        self.files
            .host
            .cipher()
            .encrypt_metadata(&metadata, &context)
            .await
            .map_err(|error| error.into_host(H::invalid))
    }
}

trait RepairFile<H: Host> {
    fn backup_target(&self, path: &str) -> (String, String, f64);
    async fn replacement(&self) -> Result<H::Bytes, H::Error>;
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

impl<H: Host> RepairFile<H> for MergeReplay<'_, H> {
    fn backup_target(&self, _: &str) -> (String, String, f64) {
        let intent = &self.journal.intent;
        (
            intent.entry_id.clone(),
            intent.path.clone(),
            intent.mutation.created_at,
        )
    }
    async fn replacement(&self) -> Result<H::Bytes, H::Error> {
        Ok(self.read_merged().await?.1)
    }
}

impl<H: Host, I> JournalWrite for ReplayFile<'_, H, I>
where
    Self: RepairFile<H>,
{
    async fn journal_excluded(&self, path: &str) -> Result<bool, H::Error> {
        self.files.host.excluded(path).await
    }
    async fn save_remote(&self) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::ApplyRemote(remote(&self.base)))
            .await
    }
    async fn save_update(&self, change: Update) -> Result<(), H::Error> {
        self.files
            .host
            .for_write()?
            .run(Op::Reconcile(vec![update::<H>(change)?]))
            .await
    }
    async fn installed(&self, path: &str) -> Result<(), H::Error> {
        let base = &self.base;
        let entry = EntryRow {
            entry_id: base.entry_id.clone(),
            path: base.path.clone(),
            revision: base.revision.unwrap_or_default(),
            blob_id: base.blob_id.clone(),
            hash: base.hash.clone(),
            deleted: base.deleted,
            updated_at: base.updated_at,
            local_mtime: None,
            local_size: None,
        };
        self.files
            .host
            .for_write()?
            .run(Op::Upsert {
                entry,
                local_path: Some(path.into()),
                with_blob: false,
            })
            .await
    }
    async fn notify(&self) -> Result<(), H::Error> {
        self.files.host.queued()
    }
    async fn backup(&self, path: &str) -> Result<(), H::Error> {
        let (hash, bytes) = self.disk_bytes()?;
        let (entry_id, path, timestamp) = self.backup_target(path);
        let copy = self
            .files
            .copy(&entry_id, &path, timestamp, (&hash, &bytes))
            .await?;
        copy.save().await.map(drop)
    }
    async fn replace_disk(&self, path: &str) -> Result<(), H::Error> {
        let (_, disk) = self.disk_bytes()?;
        let replacement = self.replacement().await?;
        if !replace(self.files.host, path, &disk, &replacement).await? {
            return Err(self.files.host.changed(vec![path.into()]));
        }
        Ok(())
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
            files.reservation.retain(ciphertext.len() as f64 * 4.0)?;
            return read_staged(files.host, &ciphertext, &blob.blob_id, &blob.hash).await;
        }
        let Some((_, cached)) = files.host.cached(&blob.blob_id).await? else {
            return Err(H::invalid(
                "Cannot recover download: cached content is missing.",
            ));
        };
        files
            .reservation
            .retain(blob::download_working_bytes(cached.len() as f64))?;
        verified(
            files.host,
            &cached,
            &blob.blob_id,
            &blob.hash,
            "Cannot recover download: content hash mismatch.",
        )
        .await
    }
}

impl<H: Host> DownloadIo for DownloadReplay<'_, H> {
    async fn disk(&self, path: &str) -> Result<Option<String>, H::Error> {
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
            let partial = disk
                .as_ref()
                .is_some_and(|(_, disk)| interrupted(disk, &previous, &received));
            if !partial {
                return Ok(Repair::IndependentEdit);
            }
        }
        // Decode text only after the partial-write check has ruled out an independent edit.
        let compare = match &disk {
            Some((_, disk)) if desired => {
                crate::vault::can_replace_text(self.files.host, path, disk, &replacement)?
            }
            _ => false,
        };
        Ok(if rules::auto_merge(path) && compare {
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

impl<H: Host> MergeIo for MergeReplay<'_, H> {
    async fn source(&self, path: &str) -> Result<Option<String>, H::Error> {
        let owner = self.files.host.local_at(path).await?;
        let disk = match owner {
            Some(owner) if owner.entry_id != self.journal.intent.entry_id => None,
            _ => self.files.read_file(path).await?,
        };
        let hash = disk.as_ref().map(|(hash, _)| hash.clone());
        *self.disk.borrow_mut() = disk;
        Ok(hash)
    }
    async fn copy(&self) -> Result<bool, H::Error> {
        let (hash, bytes) = self.read_merged().await?;
        let intent = &self.journal.intent;
        let copy = self
            .files
            .copy(
                &intent.entry_id,
                &intent.path,
                intent.mutation.created_at,
                (&hash, &bytes),
            )
            .await?;
        copy.save().await
    }
    async fn partial_merge(&self, check: bool) -> Result<bool, H::Error> {
        let intent = &self.journal.intent;
        let staged = intent
            .staged
            .as_ref()
            .ok_or_else(|| H::invalid("Missing staged merge"))?;
        let files = &self.files;
        files.reservation.retain(
            (staged.source_ciphertext.len() + staged.merged_ciphertext.len()) as f64 * 4.0,
        )?;
        let (_, received) = self.read_merged().await?;
        let disk = self.disk.borrow().clone();
        let Some((_, disk)) = disk.filter(|_| check) else {
            return Ok(false);
        };
        if !files.host.comparable(&disk, &intent.path)? {
            return Ok(false);
        }
        let previous = read_base64(
            files.host,
            &staged.source_ciphertext,
            &staged.source_blob_id,
            &intent.source_hash,
        )
        .await?;
        Ok(interrupted(&disk, &previous, &received))
    }
    async fn mark_installed(&self) -> Result<(), H::Error> {
        save_merge(self.files.host, &self.journal.intent, true).await
    }
    async fn commit_merge(&self) -> Result<(), H::Error> {
        commit_merge(self.files.host, &self.journal.intent).await
    }
}

impl From<crate::store::StateRow> for crate::recovery::EntryState {
    fn from(state: crate::store::StateRow) -> Self {
        Self {
            remote_revision: state.remote.as_ref().map(|r| r.revision),
            remote_blob_id: state.remote.and_then(|r| r.blob_id),
            local: state.local.map(|r| crate::recovery::Local {
                path: r.path,
                hash: r.hash,
                deleted: r.deleted,
            }),
            pending: state.dirty.map(|p| crate::recovery::Pending {
                mutation_id: p.mutation_id,
                op: p.op,
                base_revision: p.base_revision,
                base_blob_id: p.base_blob_id,
                hash: p.hash,
            }),
        }
    }
}

impl<H: Host> Files<'_, H> {
    pub(in crate::recovery) async fn replay(
        &self,
        stored: Stored<H::Bytes>,
    ) -> Result<bool, H::Error> {
        let state = self
            .host
            .query(read::state(stored.intent.entry_id().into()))
            .await?;
        let entries: crate::recovery::EntryState = state.map(Into::into).unwrap_or_default();
        let host = self.host;
        let reservation = self.reservation.clone();
        match stored.intent {
            Intent::Download(intent) => {
                let pending = entries.pending.as_ref().map(|p| p.mutation_id.clone());
                let Some(run) = entries.download(crate::recovery::DownloadMetadata {
                    installed_path: intent.local_path.as_ref().unwrap_or(&intent.path).clone(),
                    revision: intent.revision,
                    pending_mutation_id: intent.pending_mutation_id.clone(),
                    source_hash: intent.source.as_ref().map(|blob| blob.hash.clone()),
                    target_hash: intent.target.hash.clone(),
                    restore_previous: intent.displaced.as_ref().map(|d| d.restore_previous),
                }) else {
                    return Ok(true);
                };
                let base = Row {
                    entry_id: intent.entry_id.clone(),
                    path: Some(intent.path.clone()),
                    revision: Some(intent.revision),
                    deleted: false,
                    blob_id: Some(intent.target.blob_id.clone()),
                    hash: Some(intent.target.hash.clone()),
                    updated_at: intent.remote_updated_at,
                    local_mtime: None,
                    local_size: None,
                };
                let io = DownloadReplay {
                    files: Files { host, reservation },
                    base,
                    disk: RefCell::new(None),
                    journal: DownloadJournal {
                        intent: RefCell::new(intent),
                        source: stored.source,
                        target: stored.target,
                        pending,
                        replacement: RefCell::new(None),
                    },
                };
                replay_download(&io, &io.base, run).await
            }
            Intent::Merge(intent) => {
                let Some(run) = entries.merge(crate::recovery::MergeMetadata {
                    path: intent.path.clone(),
                    revision: intent.mutation.base_revision,
                    base_blob_id: intent.mutation.base_blob_id.clone(),
                    source_mutation_id: intent.source_mutation_id.clone(),
                    source_hash: intent.source_hash.clone(),
                    merged_hash: intent.mutation.hash.clone(),
                    installed: intent.installed.unwrap_or(false),
                    keep_source: intent.keep_source.unwrap_or(false),
                    staged: intent.staged.is_some(),
                }) else {
                    return Ok(true);
                };
                let io = MergeReplay::new(host, reservation, intent, None);
                replay_merge(&io, &io.base, run).await
            }
        }
    }
}
