//! Verify each parent's edges and each occurrence before publishing a file.
//! Reuse authenticated runs within one page, never across leases or parents.
use super::*;
use futures_util::stream::{FuturesOrdered, StreamExt};
use lease::Lease;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use sync_content::v3::PAGE_SIZE;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::application::blocks) async fn download_manifest<S: Stage<H>>(
        &self,
        remote: &Remote,
        path: &str,
        file: FileDigest,
        stage: S,
    ) -> Result<S, H::Error> {
        let lease = Lease::new(
            self,
            path,
            false,
            *remote.content_ref.root_id(),
            remote.entry_id,
            remote.revision,
        )?;
        let result = lease
            .download(file, remote.root_cipher_bytes as usize, stage)
            .await;
        lease.finish(result).await
    }

    pub(in crate::application::blocks) async fn install_staged(
        &self,
        target: &Target,
        remote: &Remote,
        old: Option<StateRow>,
        prior_length: Option<u64>,
        replay: bool,
        guard: crate::coordinator::Guard,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        let mut row = target.row.clone();
        let resources = target.resources();
        let entry = target.revision.entry_id;
        self.admit(path, false).await?;
        let mut intent = old
            .clone()
            .unwrap_or_else(|| store::Record::empty(row.entry_id.clone()).state());
        let expected = if self.host.writer().exists(path).await? {
            if !replay && intent.local.is_none() {
                return Ok(Installation::Deferred);
            }
            let hash = self
                .stage(ResourceStage::ReadAndHash, self.host.local_hash(path))
                .await?;
            if !intent.local.as_ref().is_some_and(|local| {
                !local.deleted
                    && local.path == row.path
                    && local.hash.as_ref() == Some(&hash)
                    && !intent.base.deleted
                    && intent.base.path == row.path
                    && intent.base.hash == local.hash
            }) {
                return Ok(Installation::changed(old));
            }
            Some(hash)
        } else {
            if intent.local.is_some() {
                return Ok(Installation::Deferred);
            }
            None
        };
        self.check(path, false)?;
        if !self.can_install(&row, prior_length) {
            return Ok(Installation::Deferred);
        }
        // A private manifest stage needs its recovery record before transfer.
        // Snapshots can wait until allocation, authentication and text decoding
        // succeed. Otherwise a failed allocation could hide a newer revision.
        let previous = intent.remote.clone();
        let mut observed = old;
        let journal_early = matches!(target.payload, Payload::Manifest(_))
            && !matches!(self.host.reader(), Some(Reader::Snapshot { .. }));
        if !replay && journal_early {
            intent.remote = Some(row.clone());
            self.persist(observed, intent.clone().into()).await?;
            observed = Some(intent.clone());
        }
        drop(guard);

        enum Ready<M, W> {
            Manifest(M),
            Whole(W),
        }
        let stage = match target.payload {
            Payload::Direct(block) => {
                // Attachments and large originals use the same conditional
                // publication and recovery journal even for a single new block.
                let bytes = self.fetch(remote, path, block).await?.into_bytes();
                let file = block.file();
                let stage = self
                    .stage(ResourceStage::Disk, async {
                        self.host
                            .begin_download(self.grant()?, path, file, true)
                            .await?
                            .append(bytes)
                            .await
                    })
                    .await?;
                Ready::Manifest(stage)
            }
            Payload::Manifest(file) => {
                let stage = self
                    .stage(
                        ResourceStage::Disk,
                        self.host
                            .begin_download(self.grant()?, path, file, expected.is_some()),
                    )
                    .await?;
                Ready::Manifest(self.download_manifest(remote, path, file, stage).await?)
            }
            Payload::Whole(object) => {
                let (stage, file) = self
                    .fetch_whole(
                        object,
                        path,
                        WholeUse::Install {
                            replacing: expected.is_some(),
                        },
                    )
                    .await?;
                row.hash = Some(digest(&file.sha256));
                Ready::Whole(stage)
            }
        };
        let _guard = self.coordinator.acquire(&resources, &[]).await.unwrap();
        self.admit(path, false).await?;
        if self.snapshot(entry, path).await? != observed {
            return Err(H::invalid("Changed manifest destination"));
        }
        if !self.can_install(&row, prior_length) {
            return Ok(Installation::Deferred);
        }
        intent.remote = Some(row.clone());
        if expected.is_none() {
            sync_vault_io::parents(self.host.writer(), path).await?;
            self.admit(path, false).await?;
            if !self.can_install(&row, None) {
                return Ok(Installation::Deferred);
            }
        }
        let operation = self.host.uuid()?;
        let mut journaled = journal_early || replay;
        let mut published = false;
        if !self
            .stage(ResourceStage::ReadAndHash, async {
                self.admit(path, false).await?;
                if !self.can_install(&row, prior_length) {
                    return Ok(false);
                }
                let journal = async {
                    if !replay && !journal_early {
                        self.persist(observed.clone(), intent.clone().into())
                            .await?;
                        journaled = true;
                        self.admit(path, false).await?;
                    }
                    if expected.is_some() && !self.still_owned(&intent, &[path]).await? {
                        return Ok(false);
                    }
                    self.check(path, false)?;
                    Ok(self.can_install(&row, prior_length))
                };
                let applied = match stage {
                    Ready::Manifest(stage) => {
                        stage
                            .publish(&self.host, path, expected.as_deref(), operation, journal)
                            .await?
                    }
                    Ready::Whole(stage) => {
                        stage
                            .publish(&self.host, path, expected.as_deref(), operation, journal)
                            .await?
                    }
                };
                if !applied {
                    return Ok(false);
                }
                published = true;
                if matches!(self.host.writes(path).manifest, Some(Sink::Private { .. })) {
                    return Ok(true);
                }
                self.verified_install(&row, path).await
            })
            .await?
        {
            // After a successful publication an unexpected digest is
            // ambiguous. Preserve its intent for post-install recovery.
            return Ok(if published {
                Installation::Deferred
            } else if journaled {
                Installation::retry(previous.and_then(|r| Rescan::declined(intent, r)))
            } else {
                Installation::changed(observed)
            });
        }
        self.admit(path, false).await?;
        self.persist(Some(intent), installed(row)).await?;
        if expected.is_some() {
            self.host.finish_download(operation).await?;
        }
        self.host
            .file_completed(false, path, Operation::Upsert, remote.revision);
        Ok(Installation::Applied)
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Lease<'_, '_, H, T> {
    /// Each cursor belongs to a single parent. Never combine the edges of
    /// different pages, even when they share the same block.
    async fn members(
        &self,
        parent: Option<Id>,
        kind: &str,
    ) -> Result<BTreeMap<Id, usize>, H::Error> {
        let parent_id = parent.unwrap_or(self.read.root);
        let mut after = None;
        let mut sizes = BTreeMap::new();
        let invalid = || H::invalid("Invalid manifest membership");
        for batch in 0..PAGE_SIZE.div_ceil(256) {
            let request = self
                .read
                .members(parent, after.as_deref())
                .map_err(H::invalid)?;
            let Reply::Json(value) = self.get(request).await? else {
                return Err(invalid());
            };
            let children = value["children"].as_array().ok_or_else(invalid)?;
            if value["parentId"] != parent_id.to_string() || !(1..=256).contains(&children.len()) {
                return Err(invalid());
            }
            for child in children {
                let id = child["blobId"]
                    .as_str()
                    .ok_or_else(invalid)?
                    .parse()
                    .map_err(H::invalid)?;
                let size = usize::try_from(child["sizeBytes"].as_u64().ok_or_else(invalid)?)
                    .map_err(|_| invalid())?;
                if child["kind"] != kind || sizes.insert(id, size).is_some() {
                    return Err(invalid());
                }
            }
            if value.get("after").is_some_and(|v| v.is_null()) {
                return Ok(sizes);
            }
            let cursor = format!("{}.{parent_id}.{batch}", self.read.root);
            if children.len() != 256 || value["after"] != cursor {
                return Err(invalid());
            }
            after = Some(cursor);
        }
        Err(invalid())
    }

    async fn download<S: Stage<H>>(
        &self,
        file: FileDigest,
        size: usize,
        stage: S,
    ) -> Result<S, H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let root = self.read.root;
        let bytes = self.object(root, None, size).await?;
        if bytes.len() != size {
            return Err(H::invalid("Manifest ciphertext length mismatch"));
        }
        let opened = engine
            .crypto(cipher.open_manifest(root, file, &bytes))
            .await?;
        drop(bytes);
        let manifest = opened.manifest();
        let mut output = Assembly {
            stage,
            hash: Sha256::new(),
            length: file.length,
            remaining: file.length,
        };
        match manifest.members() {
            Members::Blocks(records) => {
                let members = self.members(None, "block").await?;
                manifest
                    .check_members(&members.keys().copied().collect::<Vec<_>>())
                    .map_err(H::invalid)?;
                output = self.records(output, records, &members, None).await?;
            }
            Members::Pages(pages) => {
                let members = self.members(None, "page").await?;
                manifest
                    .check_members(&members.keys().copied().collect::<Vec<_>>())
                    .map_err(H::invalid)?;
                for (i, d) in pages.iter().enumerate() {
                    let limit = members[&d.id];
                    if !(OVERHEAD + 1..=MAX_INDEX_CIPHER).contains(&limit) {
                        return Err(H::invalid("Invalid page size"));
                    }
                    let bytes = self.object(d.id, None, limit).await?;
                    if bytes.len() != limit {
                        return Err(H::invalid("Page ciphertext length mismatch"));
                    }
                    let page = engine.crypto(cipher.open_page(&opened, i, &bytes)).await?;
                    drop(bytes);
                    let children = self.members(Some(d.id), "block").await?;
                    page.check_members(&children.keys().copied().collect::<Vec<_>>())
                        .map_err(H::invalid)?;
                    output.stage = engine
                        .stage(ResourceStage::Disk, output.stage.index(page.records()))
                        .await?;
                    output = self
                        .records(output, page.records(), &children, Some(d.id))
                        .await?;
                }
            }
        }
        if output.remaining != 0 || <[u8; 32]>::from(output.hash.finalize()) != file.sha256 {
            return Err(H::invalid("Assembled file does not match revision"));
        }
        // The final append and digest verification can outlive the last GET.
        self.ensure_active()?;
        Ok(output.stage)
    }

    async fn records<S: Stage<H>>(
        &self,
        mut output: Assembly<S>,
        records: &[Block],
        sizes: &BTreeMap<Id, usize>,
        page: Option<Id>,
    ) -> Result<Assembly<S>, H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let window = engine.http_window();
        let mut scratch = [0u8; 16 * 1024];
        let mut runs: Vec<(Block, usize)> = Vec::new();
        for &block in records {
            if let Some((_, count)) = runs.last_mut().filter(|(last, _)| *last == block) {
                *count += 1;
            } else {
                runs.push((block, 1));
            }
        }
        let mut in_flight = FuturesOrdered::new();
        let mut next_run = 0usize;
        let mut slot1_in_use = false;

        while next_run < runs.len() || !in_flight.is_empty() {
            if output.remaining != output.length {
                engine.boundary(self.path, false).await?;
            }
            while next_run < runs.len() && in_flight.len() < window {
                let (block, count) = runs[next_run];
                let limit = block.length as usize + OVERHEAD;
                if sizes.get(&block.id) != Some(&limit) {
                    return Err(H::invalid("Incorrect block membership size"));
                }
                let (uses_slot1, slot_grant) = if !slot1_in_use {
                    slot1_in_use = true;
                    (true, None)
                } else if let Some(grant) = engine.host.budget().try_request_bulk(limit as u64)? {
                    (false, Some(grant))
                } else {
                    break;
                };
                in_flight.push_back(async move {
                    let bytes = self
                        .object_pipelined(block.id, page, limit, window, slot_grant)
                        .await?;
                    Ok::<_, H::Error>((block, count, uses_slot1, bytes))
                });
                next_run += 1;
            }
            let Some(result) = in_flight.next().await else {
                break;
            };
            let (block, count, uses_slot1, bytes) = result?;
            let plain = engine.crypto(cipher.open_block(block, &bytes)).await?;
            let mut verified = Some(engine.grant()?.track(plain)?);
            drop(bytes);
            for occ in 0..count {
                if occ > 0 {
                    engine.boundary(self.path, false).await?;
                    // A long run can outlive the lease even without further GETs.
                    self.renew().await?;
                    self.ensure_active()?;
                }
                // Compare the complete authenticated descriptor (ID, length and
                // digest). The stage owns each append, so charge its independent
                // copy against the space vacated by the ciphertext. Move the
                // original on the last occurrence, including every unique block.
                let current = verified.take().expect("verified block available");
                let next = if occ + 1 < count {
                    let copy = engine.grant()?.allocate(block.length.into(), || {
                        Ok(current.copy_range(0, current.len()))
                    })?;
                    verified = Some(current);
                    copy
                } else {
                    current
                };
                let (plain, _hold) = next.into_parts();
                output.remaining = output
                    .remaining
                    .checked_sub(plain.len() as u64)
                    .ok_or_else(|| H::invalid("Oversized manifest download"))?;
                engine
                    .stage(ResourceStage::Cpu, async {
                        for start in (0..plain.len()).step_by(scratch.len()) {
                            let len = scratch.len().min(plain.len() - start);
                            plain.read(start, &mut scratch[..len]);
                            output.hash.update(&scratch[..len]);
                        }
                        Ok(())
                    })
                    .await?;
                engine.check(self.path, false)?;
                output.stage = engine
                    .stage(ResourceStage::Disk, output.stage.append(plain))
                    .await?;
                drop(_hold);
            }
            if uses_slot1 {
                slot1_in_use = false;
            }
        }
        Ok(output)
    }
}

struct Assembly<S> {
    stage: S,
    hash: Sha256,
    length: u64,
    remaining: u64,
}
