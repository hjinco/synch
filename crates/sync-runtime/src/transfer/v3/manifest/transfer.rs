use super::*;
use http::{Child, Intent, MemberKind, ObjectKind};
use serde_json::Value;
use sync_content::v3::MAX_PAGES;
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
    id: Id,
    kind: ObjectKind,
    checksum: [u8; 32],
    bytes: Charged<B>,
    _demand: Hold,
}

pub(super) struct Transfer<'a, 't, H: Host, T, S> {
    engine: &'a Blocks<'t, H, T>,
    target: &'a File,
    upload: http::Upload,
    manifest: &'a Manifest,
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
        source: &'a S,
    ) -> Self {
        Self {
            engine,
            target,
            upload,
            manifest,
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

    async fn children(&self, origins: &[Origin]) -> Result<Vec<Child>, H::Error> {
        let children = match self.manifest.members() {
            Members::Blocks(records) if records.len() == origins.len() => {
                let creates = records
                    .iter()
                    .zip(origins)
                    .filter_map(|(b, o)| (*o == Origin::Fresh).then_some(b.id))
                    .collect();
                blocks(records, &creates)
            }
            Members::Pages(pages) if pages.len() == origins.len() => {
                let mut children = Vec::with_capacity(pages.len());
                for (i, d) in pages.iter().enumerate() {
                    let plan = self.page(i).await?;
                    let fresh = origins[i] == Origin::Fresh;
                    let count = plan
                        .page
                        .records()
                        .iter()
                        .map(|block| block.id)
                        .collect::<BTreeSet<_>>()
                        .len();
                    children.push(Child {
                        blob_id: d.id,
                        kind: MemberKind::Page,
                        size_bytes: plan.page.encode().len() + OVERHEAD,
                        intent: if fresh { Intent::New } else { Intent::Reuse },
                        page_members: fresh.then_some(count),
                    });
                }
                children.sort_unstable_by_key(|c| c.blob_id);
                children
            }
            _ => return Err(H::invalid("Manifest plan does not match revision")),
        };
        Ok(children)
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

    async fn declarations(&self, children: &[Child]) -> Result<(), H::Error> {
        self.declare(self.upload.root, children).await?;
        if let Members::Pages(pages) = self.manifest.members() {
            let indices: BTreeMap<_, _> =
                pages.iter().enumerate().map(|(i, d)| (d.id, i)).collect();
            for child in children.iter().filter(|c| c.intent == Intent::New) {
                let i = *indices
                    .get(&child.blob_id)
                    .ok_or_else(|| H::invalid("Unknown page parent"))?;
                let page = self.page(i).await?;
                let members = blocks(page.page.records(), &page.creates);
                self.declare(child.blob_id, &members).await?;
            }
        }
        Ok(())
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
            id,
            kind,
            checksum,
            _demand: lane.transport(bytes.len())?,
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
        if let Some(batches) = &lane.batches {
            batches.check_quota()?;
        }
        let request = self
            .upload
            .put(
                prepared.id,
                prepared.kind,
                prepared.bytes.len(),
                prepared.checksum,
            )
            .map_err(H::invalid)?;
        let reply = lane
            .stage(
                ResourceStage::Http,
                lane.execute(
                    &self.target.path,
                    Direction::Upload,
                    &request,
                    Some(&prepared.bytes),
                ),
            )
            .await?;
        match reply {
            Reply::Json(v)
                if self.valid(&v) && v["phase"] == "open" && v["objectState"] == "live" =>
            {
                Ok(())
            }
            _ => Err(H::invalid("Unconfirmed manifest object")),
        }
    }

    async fn records(
        &mut self,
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
                        let size = prepared.bytes.len();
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

    pub(super) async fn run(&mut self, origins: &[Origin], sending: Hold) -> Result<(), H::Error> {
        let children = self.children(origins).await?;
        self.begin(&children, sending).await?;
        self.declarations(&children).await?;
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let verified = self.source.immutable_snapshot();
        match self.manifest.members() {
            Members::Blocks(records) => {
                self.records(records, origins, 0, None, verified).await?;
            }
            Members::Pages(pages) => {
                for (i, d) in pages.iter().enumerate() {
                    let page = self.page(i).await?;
                    self.records(
                        page.page.records(),
                        &page.origins,
                        d.first_offset,
                        Some(d.id),
                        verified,
                    )
                    .await?;
                    if origins[i] == Origin::Fresh {
                        let bytes = engine.crypto(cipher.seal_page(d.id, &page.page)).await?;
                        self.put(d.id, ObjectKind::Page, bytes).await?;
                    }
                }
            }
        }
        engine
            .stage(ResourceStage::Disk, self.source.check_open())
            .await?;
        let bytes = engine
            .crypto(cipher.seal_manifest(self.upload.root, self.manifest))
            .await?;
        self.put(self.upload.root, ObjectKind::Manifest, bytes)
            .await?;
        engine.admit(&self.target.path, Direction::Upload).await?;
        let status = self.control(self.upload.seal()).await?;
        if !self.valid(&status) || status["phase"] != "sealed" || !complete(&status, self.upload) {
            return Err(H::invalid("Manifest transfer is not sealed"));
        }
        Ok(())
    }
}
