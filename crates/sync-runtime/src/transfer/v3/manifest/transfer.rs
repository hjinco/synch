use super::*;
use http::{Child, Intent, MemberKind, ObjectKind};
use journal::{Journal, Parent, Plan, Sent};
use serde_json::Value;
use sync_content::v3::{MAX_PAGES, PAGE_SIZE};
use sync_scheduler::blocks::{Preparation, UploadSample, Window};
const BATCH_SIZE: usize = 256;
use std::collections::{BTreeMap, BTreeSet};

pub(super) fn matches_root(status: &Value, upload: http::Upload) -> bool {
    status["transferId"] == upload.transfer.to_string()
        && status["root"]["kind"] == "manifest"
        && status["root"]["blobId"] == upload.root.to_string()
}

pub(super) fn complete(status: &Value, upload: http::Upload) -> bool {
    matches_root(status, upload)
        && status["root"]["state"] == "live"
        && status["root"]["sizeBytes"]
            .as_u64()
            .is_some_and(|n| (OVERHEAD as u64 + 1..=MAX_INDEX_CIPHER as u64).contains(&n))
        && status["missingCount"] == 0
        && status["expectedMembers"]
            .as_u64()
            .is_some_and(|n| (1..=MAX_PAGES as u64).contains(&n))
        && status["expectedMembers"] == status["declaredMembers"]
}

fn blocks(records: &[Block], creates: &BTreeSet<Id>) -> Vec<Child> {
    let mut distinct = BTreeMap::new();
    for b in records {
        distinct.entry(b.id).or_insert(Child {
            blob_id: b.id,
            kind: MemberKind::Block,
            size_bytes: b.length as usize + OVERHEAD,
            intent: if creates.contains(&b.id) {
                Intent::New
            } else {
                Intent::Reuse
            },
            page_members: None,
        });
    }
    distinct.into_values().collect()
}

struct Prepared<B> {
    sent: Sent,
    bytes: Charged<B>,
    demand: Hold,
}

pub(super) struct Transfer<'a, 't, H: Host, T, S> {
    engine: &'a Blocks<'t, H, T>,
    target: &'a File,
    upload: http::Upload,
    manifest: &'a Manifest,
    journal: Journal<'a, 't, H, T>,
    source: &'a S,
    size: usize,
}

impl<
    'a,
    't,
    H: Host,
    T: Tables<Error: Into<H::Error>>,
    S: Source<Error = H::Error, Bytes = H::Bytes>,
> Transfer<'a, 't, H, T, S>
{
    pub(super) fn new(
        engine: &'a Blocks<'t, H, T>,
        target: &'a File,
        upload: http::Upload,
        manifest: &'a Manifest,
        journal: Journal<'a, 't, H, T>,
        source: &'a S,
    ) -> Self {
        Self {
            engine,
            target,
            upload,
            manifest,
            journal,
            source,
            size: manifest.encode().len() + OVERHEAD,
        }
    }

    async fn control(&self, request: http::Request) -> Result<Value, H::Error> {
        match self
            .engine
            .control(
                ResourceStage::Http,
                self.engine
                    .execute(&self.target.path, Direction::Upload, &request, None),
            )
            .await?
        {
            Reply::Json(value) => Ok(value),
            _ => Err(H::invalid("Missing manifest transfer response")),
        }
    }

    fn valid(&self, status: &Value) -> bool {
        matches_root(status, self.upload) && status["root"]["sizeBytes"] == self.size
    }

    async fn page(&self, index: usize) -> Result<PagePlan, H::Error> {
        let descriptor = self.manifest.descriptor(index).map_err(H::invalid)?;
        let plan = self
            .engine
            .stage(ResourceStage::Disk, self.source.page(descriptor.id))
            .await?;
        self.manifest
            .check_page(index, &plan.page)
            .map_err(H::invalid)?;
        if plan.origins.len() != plan.page.records().len() {
            return Err(H::invalid("Invalid page origins"));
        }
        Ok(plan)
    }

    pub(super) async fn prepare(&mut self, origins: Vec<Origin>) -> Result<Plan, H::Error> {
        let mut hashes = Vec::new();
        let mut objects = 1; // root
        let children = match self.manifest.members() {
            Members::Blocks(records) if records.len() == origins.len() => {
                let creates = records
                    .iter()
                    .zip(&origins)
                    .filter_map(|(b, o)| (*o == Origin::Fresh).then_some(b.id))
                    .collect();
                blocks(records, &creates)
            }
            Members::Pages(pages) if pages.len() == origins.len() => {
                let mut children = Vec::with_capacity(pages.len());
                for (i, d) in pages.iter().enumerate() {
                    let plan = self.page(i).await?;
                    let fresh = origins[i] == Origin::Fresh;
                    let members = blocks(plan.page.records(), &plan.creates);
                    if fresh {
                        objects += members.iter().filter(|c| c.intent == Intent::New).count();
                    }
                    let records = plan.page.encode();
                    children.push(Child {
                        blob_id: d.id,
                        kind: MemberKind::Page,
                        size_bytes: records.len() + OVERHEAD,
                        intent: if fresh { Intent::New } else { Intent::Reuse },
                        page_members: fresh.then_some(members.len()),
                    });
                    let row = Parent::new(records, plan.origins, members);
                    hashes.push(self.journal.save_page(d.id, &row).await?);
                }
                children.sort_unstable_by_key(|c| c.blob_id);
                children
            }
            _ => return Err(H::invalid("Manifest plan does not match revision")),
        };
        objects += children.iter().filter(|c| c.intent == Intent::New).count();
        let plan = Plan {
            root: Parent::new(self.manifest.encode(), origins, children),
            pages: hashes,
        };
        self.journal.ready(&plan, objects).await?;
        Ok(plan)
    }

    async fn declare(&self, parent: Id, children: &[Child]) -> Result<(), H::Error> {
        for (batch, chunk) in children.chunks(BATCH_SIZE).enumerate() {
            let request = self
                .upload
                .declare(parent, batch, chunk)
                .map_err(H::invalid)?;
            let reply = self.control(request).await?;
            let missing: Vec<Id> = serde_json::from_value(reply["missingIds"].clone())
                .map_err(|_| H::invalid("Invalid missing IDs"))?;
            // All declarations precede the first object PUT. A shared block
            // may be missing under several parents but has only one creator.
            let next = reply["nextBatch"].as_u64().unwrap_or_default() as usize;
            if !(batch + 1..=children.len().div_ceil(BATCH_SIZE)).contains(&next)
                || (next != batch + 1 && reply["replay"] != true)
                || missing.iter().collect::<BTreeSet<_>>().len() != missing.len()
                || missing
                    .iter()
                    .any(|id| !chunk.iter().any(|c| c.blob_id == *id))
                || chunk
                    .iter()
                    .any(|c| c.intent == Intent::New && !missing.contains(&c.blob_id))
            {
                return Err(H::invalid("Invalid declaration response"));
            }
        }
        Ok(())
    }

    async fn begin(&self, children: &[Child], sending: Hold) -> Result<(), H::Error> {
        let kind = match self.manifest.members() {
            Members::Blocks(_) => MemberKind::Block,
            Members::Pages(_) => MemberKind::Page,
        };
        let r = self.target.revision;
        let request = self
            .upload
            .begin(
                r.entry_id,
                self.upload.transfer,
                r.revision - 1,
                self.size,
                http::Root::Manifest {
                    kind,
                    distinct: children.len(),
                },
            )
            .map_err(H::invalid)?;
        let Reply::Json(status) = self
            .engine
            .begin_upload(&self.target.path, request, None, sending)
            .await?
        else {
            return Err(H::invalid("Missing manifest transfer response"));
        };
        if !self.valid(&status)
            || status["phase"] != "open"
            || status["root"]["state"] != "missing"
            || status["expectedMembers"] != children.len()
            || status["declaredMembers"] != 0
        {
            return Err(H::invalid("Invalid manifest reservation"));
        }
        Ok(())
    }

    async fn declarations(&self, plan: &Plan) -> Result<(), H::Error> {
        let children = &plan.root.children;
        self.declare(self.upload.root, children).await?;
        if let Members::Pages(pages) = self.manifest.members() {
            let indices: BTreeMap<_, _> =
                pages.iter().enumerate().map(|(i, d)| (d.id, i)).collect();
            for child in children.iter().filter(|c| c.intent == Intent::New) {
                let i = *indices
                    .get(&child.blob_id)
                    .ok_or_else(|| H::invalid("Unknown page parent"))?;
                let (_, members) = self.journal.page(plan, self.manifest, i).await?;
                self.declare(child.blob_id, &members).await?;
            }
        }
        Ok(())
    }

    /// Inspect only this object's parent. A pending storage write or an
    /// incomplete status response is never evidence that a PUT can be retried.
    async fn confirmed(&self, sent: &Sent) -> Result<bool, H::Error> {
        let id = sent.id;
        let (parent, kind) = match sent.kind {
            ObjectKind::Block { page } => (page, "block"),
            ObjectKind::Page => (None, "page"),
            ObjectKind::Manifest => (None, "manifest"),
        };
        let mut after = None;
        let key = id.to_string();
        for batch in 0..PAGE_SIZE.div_ceil(BATCH_SIZE) {
            let request = self
                .upload
                .status(parent, after.as_deref())
                .map_err(H::invalid)?;
            let status = self.control(request).await?;
            let parent_id = parent.unwrap_or(self.upload.root);
            if !self.valid(&status)
                || status["phase"] != "open"
                || status["parentId"] != parent_id.to_string()
            {
                break;
            }
            let object = if id == self.upload.root {
                Some(&status["root"])
            } else {
                status["children"]
                    .as_array()
                    .and_then(|rows| rows.iter().find(|c| c["blobId"] == key))
            };
            if let Some(object) = object {
                if object["sizeBytes"] != sent.size || object["kind"] != kind {
                    break;
                }
                let live = match object["state"].as_str() {
                    Some("live") => true,
                    Some("missing") => false,
                    _ => return Err(H::invalid("Unresolved manifest object write")),
                };
                // Detect a rolled-back cursor before sealing another body
                // for an ID that the server may already have accepted.
                if self.journal.remaining() > sync_content::v3::MAX_BLOCKS + MAX_PAGES
                    || status["missingCount"] != self.journal.remaining() + usize::from(!live)
                {
                    return Err(H::invalid("Manifest progress disagrees with journal"));
                }
                return Ok(live);
            }
            let cursor = format!("{}.{parent_id}.{batch}", self.upload.transfer);
            if status["after"] != cursor {
                break;
            }
            after = Some(cursor);
        }
        Err(H::invalid("Missing manifest object status"))
    }

    async fn body(
        lane: &Blocks<'_, H, T>,
        id: Id,
        kind: ObjectKind,
        bytes: H::Bytes,
    ) -> Result<Prepared<H::Bytes>, H::Error> {
        let bytes = lane.grant()?.track(bytes)?;
        let checksum = lane
            .stage(ResourceStage::Cpu, async {
                Ok(FileDigest::from_buffer(&*bytes).sha256)
            })
            .await?;
        Ok(Prepared {
            sent: Sent {
                id,
                kind,
                size: bytes.len(),
                checksum,
            },
            demand: lane.transport(bytes.len())?,
            bytes,
        })
    }

    async fn put(&mut self, id: Id, kind: ObjectKind, bytes: H::Bytes) -> Result<(), H::Error> {
        let prepared = Self::body(self.engine, id, kind, bytes).await?;
        self.put_prepared(self.engine, prepared).await
    }

    async fn put_prepared(
        &mut self,
        lane: &Blocks<'_, H, T>,
        prepared: Prepared<H::Bytes>,
    ) -> Result<(), H::Error> {
        // Exclusion can change while an earlier PUT is in flight, even
        // when a reused tail leaves only a page or root to send.
        lane.admit(&self.target.path, Direction::Upload).await?;
        // A prepared object is still unsent. Keep the last durable
        // cursor intact if another upload already exhausted the quota.
        if let Some(batches) = &lane.batches {
            batches.check_quota()?;
        }
        // Both the disk write and the PUT use this lane. The file's own
        // stage permit may already be preparing another block.
        self.journal.sending(lane, prepared.sent).await?;
        self.send_body(lane, prepared.bytes, prepared.demand).await
    }

    async fn send_body(
        &self,
        lane: &Blocks<'_, H, T>,
        bytes: Charged<H::Bytes>,
        _demand: Hold,
    ) -> Result<(), H::Error> {
        let sent = self
            .journal
            .last()
            .ok_or_else(|| H::invalid("Missing object cursor"))?;
        let request = self
            .upload
            .put(sent.id, sent.kind, sent.size, sent.checksum)
            .map_err(H::invalid)?;
        let cache = self.engine.host.cache()?;
        let mut retry = upload::RetryBody {
            cache,
            vault: self.engine.vault.to_string(),
            root: sent.id.to_string(),
            metadata: self.journal.cache_scope(),
            bytes: Some(bytes),
        };
        // Retain just this ciphertext while resolving an ambiguous PUT.
        for attempt in 0..2 {
            let result = lane
                .stage(
                    ResourceStage::Http,
                    lane.execute(
                        &self.target.path,
                        Direction::Upload,
                        &request,
                        retry.bytes.as_deref(),
                    ),
                )
                .await;
            match result {
                Ok(Reply::Json(v))
                    if self.valid(&v) && v["phase"] == "open" && v["objectState"] == "live" =>
                {
                    retry.bytes = None;
                    return Ok(());
                }
                Err(e) if attempt == 1 => return Err(e),
                Err(_) => {}
                _ => return Err(H::invalid("Unconfirmed manifest object")),
            }
            if self.confirmed(sent).await? {
                retry.bytes = None;
                return Ok(());
            }
        }
        unreachable!()
    }

    async fn records(
        &mut self,
        skip: &mut Option<Id>,
        records: &[Block],
        origins: &[Origin],
        mut offset: u64,
        page: Option<Id>,
        verified_snapshot: bool,
    ) -> Result<(), H::Error> {
        if origins.len() != records.len() {
            return Err(H::invalid("Invalid manifest origins"));
        }
        let engine = self.engine;
        let source = self.source;
        let path = &self.target.path;
        let items = records.iter().zip(origins).filter_map(|(&block, &origin)| {
            let start = offset;
            offset += u64::from(block.length);
            let fresh = origin == Origin::Fresh;
            if skip.is_some() {
                if fresh && *skip == Some(block.id) {
                    *skip = None;
                }
                return None;
            }
            // Only a new plan scanned from this same snapshot proves a
            // reused block. Live ranges and restored plans still verify it.
            (fresh || !verified_snapshot).then_some((block, (start, fresh)))
        });
        let reader = engine.host.reader();
        let independent_reads = matches!(reader, Some(Reader::Ranges | Reader::Snapshot { .. }));
        let preparation = Preparation::default();
        let window = Window::Upload {
            independent_reads,
            preparation: &preparation,
        };
        let mut previous = None;
        engine
            .ordered(
                window,
                items,
                (),
                async |lane, block, (offset, fresh), admission| {
                    if offset != 0 {
                        lane.boundary(path, Direction::Upload).await?;
                    }
                    lane.check(path, Direction::Upload)?;
                    let bytes = lane.grant()?.track(
                        lane.stage(ResourceStage::Disk, source.read(offset, block.length))
                            .await?,
                    )?;
                    if !fresh {
                        let digest = lane
                            .stage(ResourceStage::Cpu, async {
                                Ok(FileDigest::from_buffer(&*bytes))
                            })
                            .await?;
                        if digest != block.file() {
                            return Err(H::invalid("Reused block changed during upload"));
                        }
                        return Ok(None);
                    }
                    let cipher = lane.host.cipher().v3(lane.vault, lane.version);
                    // seal_block checks the planned length and SHA-256 before encryption.
                    let sealed = lane.crypto(cipher.seal_block(block, &bytes)).await?;
                    drop(bytes);
                    let prepared =
                        Self::body(lane, block.id, ObjectKind::Block { page }, sealed).await?;
                    Ok(Some((prepared, admission, lane.host.now())))
                },
                async |(), lane, prepared| {
                    if let Some((prepared, admission, ready)) = prepared {
                        if matches!(reader, Some(Reader::Ranges)) {
                            lane.stage(ResourceStage::Disk, source.check_open()).await?;
                        }
                        let size = prepared.sent.size;
                        self.put_prepared(lane, prepared).await?;
                        if independent_reads && lane.pipeline.is_some() {
                            lane.check_generation()?;
                            let finished = lane.host.now();
                            if let Some(last) = previous.replace(finished) {
                                lane.host.budget().block_uploaded(
                                    &preparation,
                                    UploadSample {
                                        admission,
                                        previous: last,
                                        ready,
                                        finished,
                                        bytes: size as u64,
                                    },
                                );
                            }
                        }
                    } else {
                        // A reused range has no PUT and cannot starve transport.
                        previous = None;
                    }
                    Ok(())
                },
            )
            .await
    }

    pub(super) async fn run(mut self, plan: Plan, sending: Hold) -> Result<(), H::Error> {
        self.begin(&plan.root.children, sending).await?;
        self.declarations(&plan).await?;
        self.objects(&plan, None, self.source.immutable_snapshot())
            .await
    }

    /// A cursor is written before each PUT. All earlier objects have been
    /// acknowledged. Only this object may need an identical ciphertext retry.
    pub(super) async fn resume(mut self, status: &Value, plan: &Plan) -> Result<bool, H::Error> {
        if !self.valid(status) || status["expectedMembers"] != plan.root.children.len() {
            return Err(H::invalid("Wrong manifest reservation"));
        }
        let skip = if let Some(sent) = self.journal.last() {
            let cache = self.engine.host.cache()?;
            let id = sent.id.to_string();
            if self.confirmed(sent).await? {
                cache.forget(&id);
            } else {
                let Some(bytes) = cache.take(
                    &self.engine.vault.to_string(),
                    &id,
                    &self.journal.cache_scope(),
                ) else {
                    return Ok(false);
                };
                let bytes = self.engine.grant()?.track(bytes)?;
                if bytes.len() != sent.size
                    || self
                        .engine
                        .stage(ResourceStage::Cpu, async {
                            Ok(FileDigest::from_buffer(&*bytes).sha256)
                        })
                        .await?
                        != sent.checksum
                {
                    return Err(H::invalid("Wrong retry ciphertext"));
                }
                let demand = self.engine.transport(bytes.len())?;
                self.send_body(self.engine, bytes, demand).await?;
            }
            Some(sent.id)
        } else {
            // Declaration responses may have been lost before the first PUT.
            self.declarations(plan).await?;
            None
        };
        self.objects(plan, skip, false).await?;
        Ok(true)
    }

    async fn objects(
        &mut self,
        plan: &Plan,
        mut skip: Option<Id>,
        verified_snapshot: bool,
    ) -> Result<(), H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let origins = &plan.root.origins;
        match self.manifest.members() {
            Members::Blocks(records) => {
                self.records(&mut skip, records, origins, 0, None, verified_snapshot)
                    .await?
            }
            Members::Pages(pages) => {
                // Prior pages are complete by construction of the serial cursor.
                let start = match self.journal.last() {
                    None => 0,
                    Some(sent) => {
                        let (page, complete) = match sent.kind {
                            ObjectKind::Block { page: Some(id) } => (Some(id), false),
                            ObjectKind::Page => (Some(sent.id), true),
                            ObjectKind::Manifest => (None, false),
                            _ => return Err(H::invalid("Invalid upload cursor parent")),
                        };
                        if complete {
                            skip = None;
                        }
                        match page {
                            Some(id) => {
                                pages
                                    .iter()
                                    .position(|d| d.id == id)
                                    .ok_or_else(|| H::invalid("Unknown cursor page"))?
                                    + usize::from(complete)
                            }
                            None => pages.len(),
                        }
                    }
                };
                for (i, d) in pages.iter().enumerate().skip(start) {
                    let (page, _) = self.journal.page(plan, self.manifest, i).await?;
                    self.records(
                        &mut skip,
                        page.page.records(),
                        &page.origins,
                        d.first_offset,
                        Some(d.id),
                        verified_snapshot,
                    )
                    .await?;
                    if origins[i] == Origin::Fresh {
                        if skip == Some(d.id) {
                            skip = None;
                        } else if skip.is_none() {
                            let bytes = engine.crypto(cipher.seal_page(d.id, &page.page)).await?;
                            self.put(d.id, ObjectKind::Page, bytes).await?;
                        }
                    }
                }
            }
        }
        engine
            .stage(ResourceStage::Disk, self.source.check_open())
            .await?;
        if let Some(id) = skip {
            if id != self.upload.root {
                return Err(H::invalid("Unknown object cursor"));
            }
        } else {
            let bytes = engine
                .crypto(cipher.seal_manifest(self.upload.root, self.manifest))
                .await?;
            self.put(self.upload.root, ObjectKind::Manifest, bytes)
                .await?;
        }
        if self.journal.remaining() != 0 {
            return Err(H::invalid("Incomplete manifest cursor"));
        }
        engine.admit(&self.target.path, Direction::Upload).await?;
        let status = self.control(self.upload.seal()).await?;
        if !self.valid(&status) || status["phase"] != "sealed" || !complete(&status, self.upload) {
            return Err(H::invalid("Manifest transfer is not sealed"));
        }
        Ok(())
    }
}
