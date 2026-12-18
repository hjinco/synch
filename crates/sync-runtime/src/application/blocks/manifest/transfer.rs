use super::*;
use http::{Child, Intent, MemberKind, ObjectKind};
use serde_json::Value;
use sync_content::v3::{MAX_PAGES, PAGE_SIZE};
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

pub(super) struct Transfer<'a, 't, H: Host, T, S> {
    engine: &'a Blocks<'t, H, T>,
    target: &'a File,
    upload: http::Upload,
    manifest: &'a Manifest,
    origins: &'a [Origin],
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
        origins: &'a [Origin],
        source: &'a S,
    ) -> Self {
        Self {
            engine,
            target,
            upload,
            manifest,
            origins,
            source,
            size: manifest.encode().len() + OVERHEAD,
        }
    }

    async fn control(&self, request: http::Request) -> Result<Value, H::Error> {
        match self
            .engine
            .send(&self.target.path, true, request, None)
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

    async fn children(&self) -> Result<(MemberKind, Vec<Child>), H::Error> {
        match self.manifest.members() {
            Members::Blocks(records) => {
                let creates = records
                    .iter()
                    .zip(self.origins)
                    .filter_map(|(b, o)| (*o == Origin::Fresh).then_some(b.id))
                    .collect();
                Ok((MemberKind::Block, blocks(records, &creates)))
            }
            Members::Pages(pages) => {
                let mut children = Vec::with_capacity(pages.len());
                for (i, d) in pages.iter().enumerate() {
                    let plan = self.page(i).await?;
                    let fresh = self.origins[i] == Origin::Fresh;
                    children.push(Child {
                        blob_id: d.id,
                        kind: MemberKind::Page,
                        size_bytes: plan.page.encode().len() + OVERHEAD,
                        intent: if fresh { Intent::New } else { Intent::Reuse },
                        page_members: fresh.then(|| {
                            plan.page
                                .records()
                                .iter()
                                .map(|b| b.id)
                                .collect::<BTreeSet<_>>()
                                .len()
                        }),
                    });
                }
                children.sort_unstable_by_key(|c| c.blob_id);
                Ok((MemberKind::Page, children))
            }
        }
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
            if reply["nextBatch"] != batch + 1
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

    async fn declarations(&self) -> Result<(), H::Error> {
        let (kind, children) = self.children().await?;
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
        let status = self.control(request).await?;
        if !self.valid(&status)
            || status["phase"] != "open"
            || status["root"]["state"] != "missing"
            || status["expectedMembers"] != children.len()
            || status["declaredMembers"] != 0
        {
            return Err(H::invalid("Invalid manifest reservation"));
        }
        self.declare(self.upload.root, &children).await?;
        if let Members::Pages(pages) = self.manifest.members() {
            let indices: BTreeMap<_, _> =
                pages.iter().enumerate().map(|(i, d)| (d.id, i)).collect();
            for child in children.iter().filter(|c| c.intent == Intent::New) {
                let plan = self.page(indices[&child.blob_id]).await?;
                self.declare(child.blob_id, &blocks(plan.page.records(), &plan.creates))
                    .await?;
            }
        }
        Ok(())
    }

    /// Inspect only this object's parent. A pending storage write or an
    /// incomplete status response is never evidence that a PUT can be retried.
    async fn confirmed(&self, id: Id, parent: Option<Id>, size: usize) -> Result<bool, H::Error> {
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
                if object["sizeBytes"] != size {
                    break;
                }
                return match object["state"].as_str() {
                    Some("live") => Ok(true),
                    Some("missing") => Ok(false),
                    _ => Err(H::invalid("Unresolved manifest object write")),
                };
            }
            let cursor = format!("{}.{parent_id}.{batch}", self.upload.transfer);
            if status["after"] != cursor {
                break;
            }
            after = Some(cursor);
        }
        Err(H::invalid("Missing manifest object status"))
    }

    async fn put(&self, id: Id, kind: ObjectKind, bytes: H::Bytes) -> Result<(), H::Error> {
        let bytes = self.engine.grant()?.track(bytes)?;
        let parent = match kind {
            ObjectKind::Block { page } => page,
            _ => None,
        };
        let request = self
            .upload
            .put(
                id,
                kind,
                bytes.len(),
                self.engine
                    .stage(ResourceStage::Cpu, async {
                        Ok(FileDigest::from_buffer(&*bytes).sha256)
                    })
                    .await?,
            )
            .map_err(H::invalid)?;
        // Retain just this ciphertext while resolving an ambiguous PUT.
        for attempt in 0..2 {
            let result = self
                .engine
                .send(&self.target.path, true, &request, Some(&bytes))
                .await;
            match result {
                Ok(Reply::Json(v))
                    if self.valid(&v) && v["phase"] == "open" && v["objectState"] == "live" =>
                {
                    return Ok(());
                }
                Err(e) if attempt == 1 => return Err(e),
                Err(_) => {}
                _ => return Err(H::invalid("Unconfirmed manifest object")),
            }
            if self.confirmed(id, parent, bytes.len()).await? {
                return Ok(());
            }
        }
        unreachable!()
    }

    async fn records(
        &self,
        records: &[Block],
        origins: &[Origin],
        mut offset: u64,
        page: Option<Id>,
    ) -> Result<(), H::Error> {
        if origins.len() != records.len() {
            return Err(H::invalid("Invalid manifest origins"));
        }
        for (&block, origin) in records.iter().zip(origins) {
            if offset != 0 {
                self.engine.boundary(&self.target.path, true).await?;
            }
            self.engine.check(&self.target.path, true)?;
            let bytes = self.engine.grant()?.track(
                self.engine
                    .stage(ResourceStage::Disk, self.source.read(offset, block.length))
                    .await?,
            )?;
            offset += u64::from(block.length);
            if *origin == Origin::Fresh {
                let cipher = self
                    .engine
                    .host
                    .cipher()
                    .v3(self.engine.vault, self.engine.version);
                // seal_block checks the planned length and SHA-256 before encryption.
                let sealed = self.engine.crypto(cipher.seal_block(block, &bytes)).await?;
                drop(bytes);
                self.put(block.id, ObjectKind::Block { page }, sealed)
                    .await?;
            } else if self
                .engine
                .stage(ResourceStage::Cpu, async {
                    Ok(FileDigest::from_buffer(&*bytes))
                })
                .await?
                != block.file()
            {
                return Err(H::invalid("Reused block changed during upload"));
            }
        }
        Ok(())
    }

    pub(super) async fn run(&self) -> Result<(), H::Error> {
        let count = match self.manifest.members() {
            Members::Blocks(b) => b.len(),
            Members::Pages(p) => p.len(),
        };
        if self.origins.len() != count || self.manifest.key_version() != self.engine.version {
            return Err(H::invalid("Manifest plan does not match revision"));
        }
        self.declarations().await?;
        let cipher = self
            .engine
            .host
            .cipher()
            .v3(self.engine.vault, self.engine.version);
        match self.manifest.members() {
            Members::Blocks(records) => self.records(records, self.origins, 0, None).await?,
            Members::Pages(pages) => {
                for (i, d) in pages.iter().enumerate() {
                    let plan = self.page(i).await?;
                    self.records(
                        plan.page.records(),
                        &plan.origins,
                        d.first_offset,
                        Some(d.id),
                    )
                    .await?;
                    if self.origins[i] == Origin::Fresh {
                        let bytes = self
                            .engine
                            .crypto(cipher.seal_page(d.id, &plan.page))
                            .await?;
                        self.put(d.id, ObjectKind::Page, bytes).await?;
                    }
                }
            }
        }
        self.engine
            .stage(ResourceStage::Disk, self.source.check_open())
            .await?;
        let bytes = self
            .engine
            .crypto(cipher.seal_manifest(self.upload.root, self.manifest))
            .await?;
        self.put(self.upload.root, ObjectKind::Manifest, bytes)
            .await?;
        let status = self.control(self.upload.seal()).await?;
        if !self.valid(&status) || status["phase"] != "sealed" || !complete(&status, self.upload) {
            return Err(H::invalid("Manifest transfer is not sealed"));
        }
        Ok(())
    }
}
