use super::*;
use serde::Deserialize;
use sync_content::v3::{EncryptedRevision, MAX_INDEX_CIPHER, OVERHEAD};

/// The public fields of a live list_entry_states revision. Legacy projections
/// may also be present, but never select the decoder or object route.
#[derive(Deserialize)]
#[cfg_attr(test, derive(serde::Serialize))]
#[serde(rename_all = "camelCase")]
pub struct Remote {
    pub entry_id: Id,
    pub revision: u64,
    pub deleted: bool,
    pub content_ref: ContentRef<Id>,
    pub root_cipher_bytes: u64,
    pub encrypted_metadata: String,
    pub updated_at: f64,
}

pub(super) enum Payload {
    Direct(Block),
    Manifest(FileDigest),
    Whole(http::Whole),
}

pub(super) struct Target {
    pub revision: Revision,
    pub path: String,
    pub payload: Payload,
    pub row: RemoteRow,
}

impl Target {
    pub(super) fn resources(&self) -> Resources {
        Resources {
            entries: vec![self.row.entry_id.clone()],
            paths: vec![self.path.clone()],
        }
    }
    fn length(&self) -> u64 {
        match self.payload {
            Payload::Direct(block) => block.length.into(),
            Payload::Manifest(file) => file.length,
            Payload::Whole(object) => object.length(),
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(super) async fn authenticate(&self, remote: &Remote) -> Result<Target, H::Error> {
        if remote.deleted || !crate::is_safe_size(remote.updated_at) {
            return Err(H::invalid("Invalid file revision"));
        }
        if let ContentRef::WholeV2(root) = remote.content_ref {
            return self.authenticate_whole(remote, root).await;
        }
        let revision = Revision {
            entry_id: remote.entry_id,
            revision: remote.revision,
            op: Operation::Upsert,
            content_ref: Some(remote.content_ref),
        };
        let envelope = EncryptedRevision::parse(&remote.encrypted_metadata).map_err(H::invalid)?;
        let meta = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .open_revision(revision, &envelope),
            )
            .await?;
        let file = meta
            .file()
            .ok_or_else(|| H::invalid("Missing authenticated digest"))?;
        let valid_size = match remote.content_ref {
            ContentRef::Block(_) => remote.root_cipher_bytes == file.length + OVERHEAD as u64,
            ContentRef::Manifest(_) => {
                (OVERHEAD as u64 + 1..=MAX_INDEX_CIPHER as u64).contains(&remote.root_cipher_bytes)
            }
            ContentRef::WholeV2(_) => false,
        };
        if meta.content_key_version != Some(self.version) || !valid_size {
            return Err(H::invalid("Incompatible content key or root size"));
        }
        let target = File {
            revision,
            file,
            path: meta.path,
            version: self.version,
        };
        let payload = match remote.content_ref {
            ContentRef::Block(_) => Payload::Direct(target.direct().map_err(H::invalid)?),
            ContentRef::Manifest(_) => Payload::Manifest(file),
            ContentRef::WholeV2(_) => return Err(H::invalid("Expected a v3 root")),
        };
        Ok(Target {
            revision,
            row: target.row(remote.updated_at),
            path: target.path,
            payload,
        })
    }

    async fn fetch(
        &self,
        remote: &Remote,
        path: &str,
        block: Block,
    ) -> Result<crate::blob::VerifiedContent<H::Bytes>, H::Error> {
        let request = http::direct(
            remote.content_ref,
            remote.entry_id,
            remote.revision,
            remote.root_cipher_bytes as usize,
        )
        .map_err(H::invalid)?;
        let Reply::Ciphertext(bytes) = self.send(path, false, request, None).await? else {
            return Err(H::invalid("Expected block ciphertext"));
        };
        let bytes = self.grant()?.track(bytes)?;
        let content = self
            .crypto(
                self.host
                    .cipher()
                    .v3(self.vault, self.version)
                    .open_direct(block, &bytes),
            )
            .await?;
        Ok(content)
    }

    /// The remote side records an interrupted install. Leave the original
    /// base and local ownership unchanged until conditional publication.
    pub async fn install(&self, remote: &Remote) -> Result<(), H::Error> {
        self.guarded(self.install_inner(remote)).await
    }

    async fn install_inner(&self, remote: &Remote) -> Result<(), H::Error> {
        let target = self.authenticate(remote).await?;
        if !self.install_authenticated(remote, target).await? {
            return Err(H::invalid("File installation unavailable"));
        }
        Ok(())
    }

    pub(super) async fn install_authenticated(
        &self,
        remote: &Remote,
        target: Target,
    ) -> Result<bool, H::Error> {
        let path = &target.path;
        if let Payload::Whole(object) = target.payload
            && !self.host.can_read_whole(object)
        {
            return Ok(false);
        }
        self.admit(path, false).await?;
        let observed = store::by_id(self.tables, remote.entry_id.to_string())
            .await
            .map_err(Into::into)?
            .map(|record| record.state());
        let length = target.length();
        let previous = observed.as_ref().and_then(|s| s.local.as_ref());
        let new_note = observed.as_ref().is_none_or(|state| {
            state.base.revision == 0 && state.local.is_none() && state.dirty.is_none()
        }) && self.host.stages().is_some()
            && rules::auto_merge(path)
            && matches!(remote.content_ref, ContentRef::Block(_))
            && length <= sync_content::v3::MIN_BLOCK as u64;
        let (bytes, purpose, limit) = if new_note {
            // Include full buffer copies even for a streaming host.
            let reader = manifest::Reader::Snapshot {
                limit: u32::MAX.into(),
            };
            (
                reader
                    .reservation(length, true)
                    .ok_or_else(|| H::invalid("Invalid direct length"))?,
                Purpose::Note,
                length,
            )
        } else if observed.as_ref().is_some_and(|state| state.dirty.is_some()) {
            // An authenticated echo only acknowledges an existing upload.
            self.upload_cost(path, length)
                .map_or((SLOT, Purpose::Other, 0), |cost| {
                    (cost.bytes, upload_purpose(path), cost.verification_limit)
                })
        } else if let Some((bytes, limit)) = self.install_cost(length, previous) {
            (bytes, Purpose::Other, limit)
        } else {
            return Ok(false);
        };
        let mut attempt = self
            .reserved(
                path,
                bytes,
                purpose,
                stages::OperationKind::Download {
                    manifest: matches!(remote.content_ref, ContentRef::Manifest(_)),
                },
            )
            .await?;
        attempt.host.limit_verification(limit);
        attempt
            .grant()?
            .hold(0)?
            .scope(Box::pin(attempt.install_reserved(remote, target, observed)))
            .await
    }

    pub(super) fn can_install(&self, row: &RemoteRow, local: Option<&Row>) -> bool {
        let (Some(path), Some(info)) = (row.path.as_deref(), row.v3.as_ref()) else {
            return false;
        };
        let previous = local.map(pricing::previous_limit);
        info.length.is_some_and(|length| {
            self.host.writes(path).installs(
                path,
                info.content_ref,
                length,
                previous,
                self.host.reader(),
            )
        })
    }

    async fn install_reserved(
        &self,
        remote: &Remote,
        target: Target,
        observed: Option<StateRow>,
    ) -> Result<bool, H::Error> {
        let path = &target.path;
        let row = target.row.clone();
        let resources = target.resources();
        let guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, false).await?;
        let old = self.snapshot(remote.entry_id, path).await?;
        if old != observed {
            return Ok(false);
        }
        let replay = old
            .as_ref()
            .and_then(|s| s.remote.as_ref())
            .is_some_and(|stored| {
                // A push acknowledgement has no server timestamp.
                let mut incoming = row.clone();
                incoming.updated_at = stored.updated_at;
                stored == &incoming
            });
        if let Some(state) = &old {
            if state.base.revision > remote.revision
                || (!replay
                    && state
                        .remote
                        .as_ref()
                        .is_some_and(|r| r.revision >= remote.revision))
            {
                return Err(H::invalid("Conflicting local block revision"));
            }
            let matches_local = state.local.as_ref().is_some_and(|l| {
                !l.deleted && l.path == row.path && l.v3 == row.v3 && l.hash == row.hash
            });
            if replay
                && state.base.revision == remote.revision
                && state.base.v3 == row.v3
                && state.base.hash == row.hash
                && state.dirty.as_ref().is_some_and(|p| {
                    p.base_revision == row.revision
                        && p.base_v3 == row.v3
                        && p.base_hash == row.hash
                })
            {
                return Ok(true);
            }
            if let Some(pending) = &state.dirty {
                // A lost commit response can be resolved by the exact authenticated
                // revision, even after the server has removed the transfer.
                if !matches_local
                    || pending.blocked.is_some()
                    || pending.base_revision != remote.revision - 1
                    || pending.op != Operation::Upsert
                    || pending.v3 != row.v3
                    || pending.hash != row.hash
                    || pending.encrypted_metadata != remote.encrypted_metadata
                    || pending.queued_block
                {
                    return Err(H::invalid("Conflicting pending edit"));
                }
                self.acknowledge(old.unwrap(), row, remote.entry_id, false)
                    .await?;
                return Ok(true);
            }
            if replay && state.base.revision == remote.revision && matches_local {
                return Ok(true);
            }
        }
        // An interrupted copy can leave the complete file, a short prefix
        // or an unrelated edit. Only an exact match can finish the journal.
        let previous = old.as_ref().and_then(|state| state.local.as_ref());
        let available = self.can_install(&row, previous);
        if (available || replay) && self.host.writer().exists(path).await? {
            if (!replay && previous.is_none()) || !self.host.fits_verification(path).await? {
                return Ok(false);
            }
            if replay
                && self
                    .host
                    .reader()
                    .is_some_and(|r| r.verifies(target.length()))
            {
                let hash = self
                    .stage(ResourceStage::ReadAndHash, self.host.local_hash(path))
                    .await?;
                if row.hash.as_ref() == Some(&hash) {
                    self.admit(path, false).await?;
                    self.persist(old, installed(row)).await?;
                    return Ok(true);
                }
                if previous.and_then(|r| r.hash.as_ref()) != Some(&hash) {
                    return Ok(false);
                }
            } else if previous.is_none() {
                return Ok(false);
            }
        }
        if !available {
            return Ok(false);
        }
        let Payload::Direct(block) = target.payload else {
            return self
                .install_staged(&target, remote, old, row, replay, guard)
                .await;
        };
        drop(guard);
        let content = self.fetch(remote, path, block).await?;
        let plain = self.grant()?.hold(content.bytes().capacity_bytes())?;
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, false).await?;
        if self.snapshot(remote.entry_id, path).await? != old {
            return Err(H::invalid("Changed block destination"));
        }
        self.stage(
            ResourceStage::ReadAndHash,
            self.publish(path, old, row, replay, (content, plain)),
        )
        .await
    }

    /// Buffered hosts can complete a write after another editor has saved.
    /// Verify the live result before acknowledging this revision.
    pub(super) async fn verified_install(
        &self,
        row: &RemoteRow,
        path: &str,
    ) -> Result<bool, H::Error> {
        match self.host.reader() {
            None => return Ok(false),
            Some(manifest::Reader::Snapshot { .. }) => {}
            Some(_) => return Ok(true),
        }
        self.admit(path, false).await?;
        Ok(self.host.writer().exists(path).await?
            && self.host.fits_verification(path).await?
            && row.hash.as_ref() == Some(&self.host.local_hash(path).await?))
    }

    async fn publish(
        &self,
        path: &str,
        old: Option<StateRow>,
        row: RemoteRow,
        replay: bool,
        (content, hold): (crate::blob::VerifiedContent<H::Bytes>, Hold),
    ) -> Result<bool, H::Error> {
        let writer = self.host.writer();
        let expected = old.as_ref().and_then(|s| s.local.as_ref());
        if !self.can_install(&row, expected) {
            return Ok(false);
        }
        let mut intent = old
            .clone()
            .unwrap_or_else(|| store::Record::empty(row.entry_id.clone()).state());
        intent.remote = Some(row.clone());
        let mut already_installed = false;
        let mut previous = None;
        if writer.exists(path).await? {
            if !replay && expected.is_none() {
                return Ok(false);
            }
            let current = self.host.source(path).await?;
            let hash = digest(&FileDigest::from_buffer(&current).sha256);
            if replay && row.hash.as_ref() == Some(&hash) {
                already_installed = true;
            } else if rules::auto_merge(path)
                && self.host.comparable(path, &current)?
                && expected.is_some_and(|l| {
                    !l.deleted
                        && l.path.as_ref() == row.path.as_ref()
                        && l.hash.as_ref() == Some(&hash)
                        && intent.base.hash == l.hash
                        && !intent.base.deleted
                })
            {
                previous = Some(self.grant()?.track(current)?);
            } else {
                return Ok(false);
            }
        } else if expected.is_some() {
            return Ok(false);
        }
        self.admit(path, false).await?;
        if !already_installed && !self.can_install(&row, expected) {
            return Ok(false);
        }
        self.persist(old, intent.clone().into()).await?;
        if !already_installed {
            vault::parents(writer, path).await?;
            self.admit(path, false).await?;
            if !self.can_install(&row, intent.local.as_ref()) {
                return Ok(false);
            }
            let result = if let Some(current) = previous {
                let text = H::Writer::decode(content.bytes())
                    .ok_or_else(|| H::invalid("Binary replacement unavailable"))?;
                writer
                    .replace_held(path, &vault::Expected::Bytes(&current), &text, hold)
                    .await?
            } else {
                writer
                    .create_held(path, content.bytes(), &self.host.uuid()?.to_string(), hold)
                    .await?
            };
            if result != Some(true) || !self.verified_install(&row, path).await? {
                return Ok(false);
            }
        }
        self.admit(path, false).await?;
        self.persist(Some(intent), installed(row)).await?;
        Ok(true)
    }
}
