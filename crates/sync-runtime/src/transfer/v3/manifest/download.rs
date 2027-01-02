//! Verify each parent's edges and each occurrence before publishing a file.
//! Reuse authenticated runs within one page, never across leases or parents.
use super::*;
use lease::Lease;
use reuse::LocalBlocks;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use sync_content::v3::PAGE_SIZE;
use sync_trace::evidence::pull::{Method, PathCheck, Pull, SourceCheck};

mod reuse;

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    pub(in crate::transfer::v3) async fn download_manifest<S: Stage<H>>(
        &self,
        remote: &Remote,
        path: &str,
        file: FileDigest,
        stage: S,
    ) -> Result<S, H::Error> {
        self.download_with_base(remote, path, file, stage, LocalBlocks::None)
            .await
    }

    async fn download_with_base<S: Stage<H>>(
        &self,
        remote: &Remote,
        path: &str,
        file: FileDigest,
        stage: S,
        base: LocalBlocks<H::Bytes>,
    ) -> Result<S, H::Error> {
        let lease = Lease::new(
            self,
            path,
            Direction::Download,
            *remote.content_ref.root_id(),
            remote.entry_id,
            remote.revision,
        )?;
        let result = lease
            .download(file, remote.root_cipher_bytes as usize, stage, &base)
            .await;
        lease.finish(result).await
    }

    pub(in crate::transfer::v3) async fn install_staged(
        &self,
        target: &Target,
        remote: &Remote,
        old: Option<StateRow>,
        prior_length: Option<u64>,
        replay: bool,
        guard: crate::execution::coordinator::Guard,
    ) -> Result<Installation, H::Error> {
        let path = &target.path;
        let mut row = target.row.clone();
        let resources = target.resources();
        let entry = target.revision.entry_id;
        self.admit(path, Direction::Download).await?;
        let mut intent = install_intent(old.as_ref(), &row.entry_id);
        let local = intent.local.as_ref();
        let (expected, base) = if self.host.writer().exists(path).await? {
            if !replay && local.is_none() {
                return Ok(Installation::Deferred);
            }
            let (hash, base) = self
                .stage(
                    ResourceStage::ReadAndHash,
                    self.download_base(target, prior_length),
                )
                .await?;
            if !local.is_some_and(|local| {
                !local.deleted
                    && local.path == row.path
                    && local.hash.as_ref() == Some(&hash)
                    && !intent.base.deleted
                    && intent.base.path == row.path
                    && intent.base.hash == local.hash
            }) {
                self.pull_row(&row, || Pull::Source(SourceCheck::Changed));
                return Ok(Installation::changed(old));
            }
            self.pull_row(&row, || Pull::Source(SourceCheck::MatchesPrior));
            (Some(hash), base)
        } else {
            if local.is_some() {
                return Ok(Installation::Deferred);
            }
            (None, LocalBlocks::None)
        };
        self.check(path, Direction::Download)?;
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
        self.pull_row(&row, || Pull::Fetching);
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
                Ready::Manifest(
                    self.download_with_base(remote, path, file, stage, base)
                        .await?,
                )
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
        self.pull_row(&row, || Pull::Fetched { verified: true });
        let _guard = self.coordinator.acquire(&resources).await;
        self.admit(path, Direction::Download).await?;
        if self.snapshot(entry, path).await? != observed {
            self.pull_row(&row, || Pull::Owner(PathCheck::Changed));
            return Err(H::invalid("Changed manifest destination"));
        }
        if !self.can_install(&row, prior_length) {
            return Ok(Installation::Deferred);
        }
        intent.remote = Some(row.clone());
        if expected.is_none() {
            sync_vault_io::parents(self.host.writer(), path).await?;
            self.admit(path, Direction::Download).await?;
            if !self.can_install(&row, None) {
                return Ok(Installation::Deferred);
            }
        }
        let operation = self.host.uuid()?;
        let mut journaled = journal_early || replay;
        let mut published = false;
        if !self
            .stage(ResourceStage::ReadAndHash, async {
                self.admit(path, Direction::Download).await?;
                if !self.can_install(&row, prior_length) {
                    return Ok(false);
                }
                let journal = async {
                    if !replay && !journal_early {
                        self.persist(observed.clone(), intent.clone().into())
                            .await?;
                        journaled = true;
                        self.admit(path, Direction::Download).await?;
                    }
                    if expected.is_some() && !self.still_owned(&intent, &[path]).await? {
                        return Ok(false);
                    }
                    self.check(path, Direction::Download)?;
                    Ok(self.can_install(&row, prior_length))
                };
                let write = self.writing(
                    &intent,
                    path,
                    if expected.is_some() {
                        Method::Replace
                    } else {
                        Method::Create
                    },
                    None,
                );
                let applied = write.conditional(match stage {
                    Ready::Manifest(stage) => {
                        stage
                            .publish(&self.host, path, expected.as_deref(), operation, journal)
                            .await
                    }
                    Ready::Whole(stage) => {
                        stage
                            .publish(&self.host, path, expected.as_deref(), operation, journal)
                            .await
                    }
                })?;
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
            return Ok(
                if published || self.coordinator.recovery_pending(&row.entry_id) {
                    Installation::Deferred
                } else if journaled {
                    Installation::retry(previous.and_then(|r| Rescan::declined(intent, r)))
                } else {
                    Installation::changed(observed)
                },
            );
        }
        self.admit(path, Direction::Download).await?;
        if self.coordinator.recovery_pending(&row.entry_id) {
            return Ok(Installation::Deferred);
        }
        self.persist(Some(intent), installed(row)).await?;
        if expected.is_some() {
            self.host.finish_download(operation).await?;
        }
        self.host.file_completed(
            Direction::Download,
            path,
            Operation::Upsert,
            remote.revision,
        );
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
            let Reply::Json(value) = self.get(self.engine, request).await? else {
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
        base: &LocalBlocks<H::Bytes>,
    ) -> Result<S, H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let root = self.read.root;
        let bytes = self.object(engine, root, None, size).await?;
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
                output = self.records(output, records, &members, None, base).await?;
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
                    let bytes = self.object(engine, d.id, None, limit).await?;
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
                        .records(output, page.records(), &children, Some(d.id), base)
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
        output: Assembly<S>,
        records: &[Block],
        sizes: &BTreeMap<Id, usize>,
        page: Option<Id>,
        base: &LocalBlocks<H::Bytes>,
    ) -> Result<Assembly<S>, H::Error> {
        // A run can only share a verified block when every field of its
        // authenticated descriptor agrees, and only within this parent.
        let mut offset = output.length - output.remaining;
        let runs = records.chunk_by(|a, b| a == b).map(|run| {
            let start = offset;
            offset += u64::from(run[0].length) * run.len() as u64;
            (run[0], (start, run.len()))
        });
        let mut scratch = [0u8; 16 * 1024];
        self.engine
            .ordered(
                sync_scheduler::blocks::Window::Download,
                runs,
                output,
                async |lane, block, (offset, count), _| {
                    if offset != 0 {
                        lane.boundary(self.path, Direction::Download).await?;
                    }
                    let limit = block.length as usize + OVERHEAD;
                    if sizes.get(&block.id) != Some(&limit) {
                        return Err(H::invalid("Incorrect block membership size"));
                    }
                    if let Some(verified) = base.read(lane, self.path, offset, block).await? {
                        return Ok((verified, count));
                    }
                    let bytes = self.object(lane, block.id, page, limit).await?;
                    let cipher = lane.host.cipher().v3(lane.vault, lane.version);
                    let plain = lane.crypto(cipher.open_block(block, &bytes)).await?;
                    Ok((lane.grant()?.track(plain)?, count))
                },
                async |mut output, lane, (verified, count)| {
                    // Each append owns its bytes. Charge copies in the space
                    // vacated by ciphertext, then move the original on the last.
                    lane.admit(self.path, Direction::Download).await?;
                    for _ in 1..count {
                        let copy = lane.grant()?.allocate(verified.len() as u64, || {
                            Ok(verified.copy_range(0, verified.len()))
                        })?;
                        output = self.append(lane, output, copy, &mut scratch).await?;
                        lane.boundary(self.path, Direction::Download).await?;
                    }
                    self.append(lane, output, verified, &mut scratch).await
                },
            )
            .await
    }

    async fn append<S: Stage<H>>(
        &self,
        lane: &Blocks<'_, H, T>,
        mut output: Assembly<S>,
        verified: Charged<H::Bytes>,
        scratch: &mut [u8],
    ) -> Result<Assembly<S>, H::Error> {
        // A verified run may have waited behind a slow GET or append.
        self.ensure_active()?;
        let (plain, _hold) = verified.into_parts();
        output.remaining = output
            .remaining
            .checked_sub(plain.len() as u64)
            .ok_or_else(|| H::invalid("Oversized manifest download"))?;
        lane.stage(ResourceStage::Cpu, async {
            for start in (0..plain.len()).step_by(scratch.len()) {
                let len = scratch.len().min(plain.len() - start);
                plain.read(start, &mut scratch[..len]);
                output.hash.update(&scratch[..len]);
            }
            Ok(())
        })
        .await?;
        // The last occurrence can spend half a lease waiting for a
        // predecessor, even when the entire run shared one GET.
        self.renew().await?;
        output.stage = lane
            .stage(ResourceStage::Disk, async {
                self.ensure_active()?;
                output.stage.append(plain).await
            })
            .await?;
        Ok(output)
    }
}

struct Assembly<S> {
    stage: S,
    hash: Sha256,
    length: u64,
    remaining: u64,
}
