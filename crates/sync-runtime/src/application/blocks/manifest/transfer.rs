use super::*;
use futures_util::stream::{FuturesUnordered, StreamExt};
use http::{Child, Intent, MemberKind, ObjectKind};
use journal::{Journal, Parent, Plan, Sent};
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
    async fn object_status(&self, sent: &Sent) -> Result<(bool, usize), H::Error> {
        object_status(self.engine, &self.target.path, self.upload, self.size, sent).await
    }

    async fn confirmed(&self, sent: &Sent) -> Result<bool, H::Error> {
        let (live, missing_count) = self.object_status(sent).await?;
        let remaining = self.journal.remaining();
        let in_flight = self.journal.in_flight().len().max(1);
        // Detect a rolled-back cursor before sealing another body
        // for an ID that the server may already have accepted.
        if remaining > sync_content::v3::MAX_BLOCKS + MAX_PAGES
            || missing_count < remaining + usize::from(!live)
            || missing_count > remaining + in_flight
        {
            return Err(H::invalid("Manifest progress disagrees with journal"));
        }
        Ok(live)
    }

    async fn put(&mut self, id: Id, kind: ObjectKind, bytes: H::Bytes) -> Result<(), H::Error> {
        let bytes = self.engine.grant()?.track(bytes)?;
        let checksum = self
            .engine
            .stage(ResourceStage::Cpu, async {
                Ok(FileDigest::from_buffer(&*bytes).sha256)
            })
            .await?;
        let sent = Sent {
            id,
            kind,
            size: bytes.len(),
            checksum,
        };
        self.journal.sending(sent.clone(), 1).await?;
        self.send_body_for(&sent, bytes).await?;
        self.journal.confirm(sent.id).await
    }

    async fn send_body_for(&self, sent: &Sent, bytes: Charged<H::Bytes>) -> Result<(), H::Error> {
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
            let result = self
                .engine
                .send(&self.target.path, true, &request, retry.bytes.as_deref())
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
    ) -> Result<(), H::Error> {
        if origins.len() != records.len() {
            return Err(H::invalid("Invalid manifest origins"));
        }
        let window = self.engine.http_window();
        let cache_scope = self.journal.cache_scope();
        let engine = self.engine;
        let path = &self.target.path;
        let upload = self.upload;
        let root_size = self.size;
        let mut in_flight = FuturesUnordered::new();
        let mut slot1_in_use = false;

        for (&block, origin) in records.iter().zip(origins) {
            if skip.is_some() {
                if *origin == Origin::Fresh && *skip == Some(block.id) {
                    *skip = None;
                }
                offset += u64::from(block.length);
                continue;
            }
            if offset != 0 {
                self.engine.boundary(&self.target.path, true).await?;
            }
            self.engine.check(&self.target.path, true)?;
            if *origin == Origin::Fresh {
                let bytes = self.engine.grant()?.track(
                    self.engine
                        .stage(ResourceStage::Disk, self.source.read(offset, block.length))
                        .await?,
                )?;
                offset += u64::from(block.length);
                let cipher = self
                    .engine
                    .host
                    .cipher()
                    .v3(self.engine.vault, self.engine.version);
                // seal_block checks the planned length and SHA-256 before encryption.
                let sealed = self.engine.crypto(cipher.seal_block(block, &bytes)).await?;
                drop(bytes);
                let checksum = self
                    .engine
                    .stage(ResourceStage::Cpu, async {
                        Ok(FileDigest::from_buffer(&sealed).sha256)
                    })
                    .await?;
                let extra_bytes = sealed.capacity_bytes() + sealed.len() as u64;
                let (uses_slot1, tracked_bytes, transport_hold) = loop {
                    if !slot1_in_use {
                        let tracked = self.engine.grant()?.track(sealed)?;
                        slot1_in_use = true;
                        break (true, tracked, None);
                    }
                    if let Some(slot_grant) =
                        self.engine.host.budget().try_request_bulk(extra_bytes)?
                    {
                        let tracked = slot_grant.track(sealed)?;
                        let hold = slot_grant.hold(tracked.len() as u64)?;
                        break (false, tracked, Some(hold));
                    }
                    // Budget cannot grant an extra block buffer: dynamically
                    // fall back by draining an in-flight PUT.
                    let Some(result) = in_flight.next().await else {
                        unreachable!("slot1_in_use implies at least one in-flight PUT");
                    };
                    let (confirmed_id, was_slot1) = result?;
                    if was_slot1 {
                        slot1_in_use = false;
                    }
                    self.journal.confirm(confirmed_id).await?;
                };
                let sent = Sent {
                    id: block.id,
                    kind: ObjectKind::Block { page },
                    size: tracked_bytes.len(),
                    checksum,
                };
                self.journal.sending(sent.clone(), window).await?;
                let remaining_at_send = self.journal.remaining();
                let scope = cache_scope.as_str();
                in_flight.push(async move {
                    send_block_body(
                        engine,
                        path,
                        upload,
                        root_size,
                        &sent,
                        scope,
                        tracked_bytes,
                        transport_hold,
                        window,
                        remaining_at_send,
                    )
                    .await?;
                    Ok::<_, H::Error>((sent.id, uses_slot1))
                });
                while in_flight.len() >= window {
                    let Some(result) = in_flight.next().await else {
                        break;
                    };
                    let (confirmed_id, was_slot1) = result?;
                    if was_slot1 {
                        slot1_in_use = false;
                    }
                    self.journal.confirm(confirmed_id).await?;
                }
            } else {
                let bytes = self.engine.grant()?.track(
                    self.engine
                        .stage(ResourceStage::Disk, self.source.read(offset, block.length))
                        .await?,
                )?;
                offset += u64::from(block.length);
                if self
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
        }
        while let Some(result) = in_flight.next().await {
            let (confirmed_id, _) = result?;
            self.journal.confirm(confirmed_id).await?;
        }
        Ok(())
    }

    pub(super) async fn run(mut self, plan: Plan, sending: Hold) -> Result<(), H::Error> {
        self.begin(&plan.root.children, sending).await?;
        self.declarations(&plan).await?;
        self.objects(&plan, None).await
    }

    /// Every in-flight object is written to the cursor before its PUT.
    /// Reconcile every entry in `in_flight` (or legacy `last`) against server
    /// status before retrying only exact cached ciphertexts.
    pub(super) async fn resume(mut self, status: &Value, plan: &Plan) -> Result<bool, H::Error> {
        if !self.valid(status) || status["expectedMembers"] != plan.root.children.len() {
            return Err(H::invalid("Wrong manifest reservation"));
        }
        let pending = self.journal.pending_reconcile();
        let skip = if !pending.is_empty() {
            let mut statuses = Vec::with_capacity(pending.len());
            let mut expected_missing = None;
            for sent in &pending {
                let (live, missing_count) = self.object_status(sent).await?;
                if let Some(prev) = expected_missing
                    && prev != missing_count
                {
                    return Err(H::invalid("Manifest progress disagrees with journal"));
                }
                expected_missing = Some(missing_count);
                statuses.push((sent.clone(), live));
            }
            let unconfirmed_in_flight = statuses.iter().filter(|(_, live)| !live).count();
            let missing_count = expected_missing.unwrap();
            if self.journal.remaining() > sync_content::v3::MAX_BLOCKS + MAX_PAGES
                || missing_count != self.journal.remaining() + unconfirmed_in_flight
            {
                return Err(H::invalid("Manifest progress disagrees with journal"));
            }
            let cache = self.engine.host.cache()?;
            let vault = self.engine.vault.to_string();
            let scope = self.journal.cache_scope();
            for (sent, live) in &statuses {
                if *live {
                    cache.forget(&sent.id.to_string());
                    self.journal.confirm(sent.id).await?;
                }
            }
            // Cancel the transfer if any unconfirmed ciphertext was evicted.
            if statuses.iter().any(|(sent, live)| {
                !*live && cache.get(&vault, &sent.id.to_string(), &scope).is_none()
            }) {
                for (sent, _) in &statuses {
                    cache.forget(&sent.id.to_string());
                }
                return Ok(false);
            }
            for (sent, live) in &statuses {
                if *live {
                    continue;
                }
                let id = sent.id.to_string();
                let Some(bytes) = cache.take(&vault, &id, &scope) else {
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
                self.send_body_for(sent, bytes).await?;
                self.journal.confirm(sent.id).await?;
            }
            self.journal.last().map(|s| s.id)
        } else {
            // Declaration responses may have been lost before the first PUT.
            self.declarations(plan).await?;
            None
        };
        self.objects(plan, skip).await?;
        Ok(true)
    }

    async fn objects(&mut self, plan: &Plan, mut skip: Option<Id>) -> Result<(), H::Error> {
        let engine = self.engine;
        let cipher = engine.host.cipher().v3(engine.vault, engine.version);
        let origins = &plan.root.origins;
        match self.manifest.members() {
            Members::Blocks(records) => self.records(&mut skip, records, origins, 0, None).await?,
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
        let status = self.control(self.upload.seal()).await?;
        if !self.valid(&status) || status["phase"] != "sealed" || !complete(&status, self.upload) {
            return Err(H::invalid("Manifest transfer is not sealed"));
        }
        Ok(())
    }
}

async fn object_status<H: Host, T: Tables<Error: Into<H::Error>>>(
    engine: &Blocks<'_, H, T>,
    path: &str,
    upload: http::Upload,
    root_size: usize,
    sent: &Sent,
) -> Result<(bool, usize), H::Error> {
    let id = sent.id;
    let (parent, kind) = match sent.kind {
        ObjectKind::Block { page } => (page, "block"),
        ObjectKind::Page => (None, "page"),
        ObjectKind::Manifest => (None, "manifest"),
    };
    let mut after = None;
    let key = id.to_string();
    for batch in 0..PAGE_SIZE.div_ceil(BATCH_SIZE) {
        let request = upload
            .status(parent, after.as_deref())
            .map_err(H::invalid)?;
        let reply = engine
            .control(
                ResourceStage::Http,
                engine.execute(path, true, &request, None),
            )
            .await?;
        let Reply::Json(status) = reply else {
            return Err(H::invalid("Missing manifest transfer response"));
        };
        let parent_id = parent.unwrap_or(upload.root);
        if !matches_root(&status, upload)
            || status["root"]["sizeBytes"] != root_size
            || status["phase"] != "open"
            || status["parentId"] != parent_id.to_string()
        {
            break;
        }
        let object = if id == upload.root {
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
            let missing_count = status["missingCount"]
                .as_u64()
                .and_then(|n| usize::try_from(n).ok())
                .ok_or_else(|| H::invalid("Manifest progress disagrees with journal"))?;
            return Ok((live, missing_count));
        }
        let cursor = format!("{}.{parent_id}.{batch}", upload.transfer);
        if status["after"] != cursor {
            break;
        }
        after = Some(cursor);
    }
    Err(H::invalid("Missing manifest object status"))
}

#[allow(clippy::too_many_arguments)]
async fn send_block_body<H: Host, T: Tables<Error: Into<H::Error>>>(
    engine: &Blocks<'_, H, T>,
    path: &str,
    upload: http::Upload,
    root_size: usize,
    sent: &Sent,
    cache_scope: &str,
    bytes: Charged<H::Bytes>,
    transport_hold: Option<Hold>,
    window: usize,
    remaining_at_send: usize,
) -> Result<(), H::Error> {
    let request = upload
        .put(sent.id, sent.kind, sent.size, sent.checksum)
        .map_err(H::invalid)?;
    let cache = engine.host.cache()?;
    let mut retry = upload::RetryBody {
        cache,
        vault: engine.vault.to_string(),
        root: sent.id.to_string(),
        metadata: cache_scope.to_owned(),
        bytes: Some(bytes),
    };
    for attempt in 0..2 {
        let result = engine
            .http_stage(window, async {
                let body = retry.bytes.as_deref();
                match &transport_hold {
                    Some(hold) => {
                        let hold = Hold::group(vec![Hold::current(), hold.clone()]);
                        engine.execute_held(path, true, &request, body, hold).await
                    }
                    None => engine.execute(path, true, &request, body).await,
                }
            })
            .await;
        match result {
            Ok(Reply::Json(v))
                if matches_root(&v, upload)
                    && v["root"]["sizeBytes"] == root_size
                    && v["phase"] == "open"
                    && v["objectState"] == "live" =>
            {
                retry.bytes = None;
                return Ok(());
            }
            Err(e) if attempt == 1 => return Err(e),
            Err(e) => {
                // Propagate generation/session cancellation immediately without
                // issuing a status check.
                engine.check(path, true)?;
                let (live, missing_count) =
                    object_status(engine, path, upload, root_size, sent).await?;
                if remaining_at_send > sync_content::v3::MAX_BLOCKS + MAX_PAGES
                    || missing_count > remaining_at_send + window
                {
                    return Err(H::invalid("Manifest progress disagrees with journal"));
                }
                if window == 1 && missing_count != remaining_at_send + usize::from(!live) {
                    return Err(H::invalid("Manifest progress disagrees with journal"));
                }
                if live {
                    retry.bytes = None;
                    return Ok(());
                }
                let _ = e;
            }
            _ => return Err(H::invalid("Unconfirmed manifest object")),
        }
    }
    unreachable!()
}
