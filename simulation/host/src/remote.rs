//! Dispatch V3 operations to the Rust remote or Bun API engine. Both see
//! public revisions and encrypted objects only. Unexpected routes fail closed.
use crate::{Device, Error, Result, clock::Lane, digest, trace::Kind};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    ops::Bound::{Excluded, Included},
};
use sync_content::v3::{FileDigest, Id};
use sync_protocol::{
    realtime::V3Mutation,
    transport::v3::{self as http, Reply},
};
use sync_resources::memory::Hold;
use sync_runtime::{
    execution::{listing::Request, publication::BatchReply},
    transfer::v3::Page,
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RemoteKind {
    #[default]
    Memory,
    #[cfg(feature = "api")]
    Api,
}

#[derive(Default)]
pub struct Remote {
    pub cursor: u64,
    #[cfg(feature = "api")]
    pub(crate) engine: Option<crate::server::Server>,
    #[cfg(feature = "api")]
    pub stale_rejections: usize,
    #[cfg(feature = "correctness")]
    pub(crate) subscribers: crate::session::network::Subscribers,
    by_entry: HashMap<String, u64>,
    heads: BTreeMap<u64, Value>,
    objects: HashMap<String, Vec<u8>>,
    transfers: HashMap<String, Value>,
    members: HashMap<String, Vec<Value>>,
}

#[cfg(feature = "correctness")]
fn broadcast_cursor(reply: &Value) -> Result<Option<u64>> {
    match reply.get("broadcastCursor") {
        Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_u64()
            .map(Some)
            .ok_or_else(|| "invalid broadcast cursor".into()),
        None => Err("missing broadcast cursor".into()),
    }
}

fn json_size(value: &impl serde::Serialize) -> usize {
    serde_json::to_vec(value).expect("valid JSON").len()
}

impl Remote {
    pub(crate) fn open(kind: RemoteKind, _clock: &crate::clock::Clock) -> Result<Self> {
        match kind {
            RemoteKind::Memory => Ok(Self::default()),
            #[cfg(feature = "api")]
            RemoteKind::Api => Ok(Self {
                engine: Some(crate::server::Server::open(_clock.clone())?),
                ..Self::default()
            }),
        }
    }

    #[cfg(feature = "correctness")]
    pub(crate) fn heads(&self) -> Result<Vec<Value>> {
        self.engine.as_ref().ok_or("missing server")?.heads()
    }

    pub(crate) fn insert_seed(
        &mut self,
        entry: Id,
        root: Id,
        encrypted: String,
        bytes: Vec<u8>,
    ) -> Result<u64> {
        #[cfg(feature = "api")]
        if self.engine.is_some() {
            return Err("API fixtures must use the upload pipeline".into());
        }
        self.cursor += 1;
        let seq = self.cursor;
        let reference = sync_content::ContentRef::Block(root);
        self.heads.insert(seq, json!({
            "entryId":entry, "updatedSeq":seq, "updatedAt":seq, "revision":1, "deleted":false,
            "contentRef":reference, "rootCipherBytes":bytes.len(), "encryptedMetadata":encrypted,
        }));
        self.objects.insert(root.to_string(), bytes);
        self.by_entry.insert(entry.to_string(), seq);
        Ok(seq)
    }

    fn page(&self, req: &Request) -> Result<Value> {
        let target = req.target_cursor.unwrap_or(self.cursor);
        let after = req
            .after
            .as_ref()
            .map_or(req.since_cursor, |a| a.updated_seq);
        if after > target || target > self.cursor {
            return Err("Invalid cursor".into());
        }
        let mut rows: Vec<&Value> = if let Some(ids) = &req.entry_ids {
            let mut seq: Vec<_> = ids
                .iter()
                .filter_map(|id| self.by_entry.get(id))
                .filter(|n| **n > after && **n <= target)
                .collect();
            seq.sort_unstable();
            seq.into_iter().map(|n| &self.heads[n]).collect()
        } else {
            self.heads
                .range((Excluded(after), Included(target)))
                .take(req.limit + 1)
                .map(|(_, head)| head)
                .collect()
        };
        let more = rows.len() > req.limit;
        rows.truncate(req.limit);
        let next = more.then(|| {
            let last = rows.last().unwrap();
            json!({"entryId":last["entryId"],"updatedSeq":last["updatedSeq"]})
        });
        Ok(json!({"entries":rows, "targetCursor":target, "hasMore":more, "nextAfter":next}))
    }

    fn revision(&self, id: &str) -> u64 {
        self.by_entry
            .get(id)
            .map_or(0, |n| self.heads[n]["revision"].as_u64().unwrap())
    }

    fn commit(&mut self, mutation: &Value) -> Result<Value> {
        let id = mutation["entryId"].as_str().ok_or("Invalid entry ID")?;
        let old = self.by_entry.get(id).copied();
        let base = self.revision(id);
        if mutation["baseRevision"] != base {
            return Ok(
                json!({"status":"rejected","code":"stale_revision","entryId":id,
                "mutationId":mutation["mutationId"],"expectedBaseRevision":base,
                "receivedBaseRevision":mutation["baseRevision"]}),
            );
        }
        let reference = &mutation["contentRef"];
        let deleted = mutation["op"] == "delete";
        let bytes = if deleted {
            if old.is_none_or(|n| self.heads[&n]["deleted"] == true)
                || !reference.is_null()
                || mutation.get("transferId").is_some()
            {
                return Err("Invalid deletion".into());
            }
            None
        } else {
            let root = reference["rootId"]
                .as_str()
                .ok_or("Missing content reference")?;
            if let Some(transfer) = mutation["transferId"].as_str() {
                // A client recovering a lost PUT must obtain a definitive
                // rejection before it can safely allocate a new mutation.
                let Some(status) = self.transfers.remove(transfer) else {
                    return Ok(
                        json!({"status":"rejected","code":"invalid_upload","entryId":id,
                        "mutationId":mutation["mutationId"],"message":"upload does not match this mutation"}),
                    );
                };
                if status["phase"] != "sealed" || status["root"]["blobId"] != root {
                    return Err("Invalid transfer reference".into());
                }
            } else if old.is_none_or(|n| &self.heads[&n]["contentRef"] != reference) {
                return Err("Metadata-only commit changed content".into());
            }
            Some(self.object(root)?.len())
        };
        self.cursor += 1;
        let next = json!({
            "entryId": id, "revision": base + 1, "updatedSeq":self.cursor, "updatedAt": self.cursor,
            "contentRef":reference, "rootCipherBytes":bytes, "deleted":deleted,
            "encryptedMetadata":mutation["encryptedMetadata"],
        });
        if let Some(seq) = old {
            self.heads.remove(&seq).unwrap();
        }
        self.by_entry.insert(id.into(), self.cursor);
        self.heads.insert(self.cursor, next);
        let reply = json!({"status":"accepted", "entryId":id, "mutationId":mutation["mutationId"],
            "revision":base + 1, "cursor":self.cursor});
        Ok(reply)
    }

    fn object(&self, id: &str) -> Result<&[u8]> {
        self.objects
            .get(id)
            .map(Vec::as_slice)
            .ok_or("Missing encrypted object".into())
    }

    fn put_batch(&mut self, frame: &[u8]) -> Result<Value> {
        if frame.get(..4) != Some(b"SBT2") {
            return Err("Invalid frame".into());
        }
        let count =
            u16::from_be_bytes(frame.get(4..6).ok_or("Short header")?.try_into().unwrap()) as usize;
        let mut offset = 6 + 108 * count;
        let mut results = Vec::with_capacity(count);
        for header in frame
            .get(6..offset)
            .ok_or("Invalid table")?
            .as_chunks::<108>()
            .0
        {
            let id = |pos: usize| {
                Id::from_bytes(header[pos..pos + 16].try_into().unwrap()).map(|id| id.to_string())
            };
            let transfer = id(0)?;
            let root = id(48)?;
            let size = u32::from_be_bytes(header[72..76].try_into().unwrap()) as usize;
            let bytes = frame.get(offset..offset + size).ok_or("Short ciphertext")?;
            if transfer != id(16)? || FileDigest::of(bytes).sha256 != header[76..] {
                return Err("Invalid batch item".into());
            }
            offset += size;
            self.objects.insert(root.clone(), bytes.to_vec());
            self.transfers
                .insert(transfer.clone(), sealed(&transfer, &root, size));
            results.push(json!({"transferId":transfer,"mutationId":transfer,"status":"sealed","expiresAt":900000}));
        }
        if offset != frame.len() {
            return Err("Trailing ciphertext".into());
        }
        Ok(json!({"results":results}))
    }

    fn get_batch(&self, request: &Value) -> Result<Vec<u8>> {
        let items = request["items"].as_array().ok_or("Missing batch items")?;
        let mut frame = b"SGB1".to_vec();
        frame.extend_from_slice(&(items.len() as u16).to_be_bytes());
        for (i, item) in items.iter().enumerate() {
            let seq = self
                .by_entry
                .get(item["entryId"].as_str().ok_or("Invalid ID")?)
                .ok_or("Missing entry")?;
            let head = &self.heads[seq];
            if item["revision"] != head["revision"]
                || item["rootId"] != head["contentRef"]["rootId"]
            {
                return Err("Stale download".into());
            }
            let data = self.object(item["rootId"].as_str().ok_or("Missing root")?)?;
            frame.extend_from_slice(&(i as u16).to_be_bytes());
            frame.extend_from_slice(&0u16.to_be_bytes());
            frame.extend_from_slice(&(data.len() as u32).to_be_bytes());
            frame.extend_from_slice(data);
        }
        Ok(frame)
    }

    // Read leases and interrupted transfer status use the same member
    // pages, with different cursor scopes. A transfer can be interrupted
    // before the first declaration, or after any child has become live.
    fn member_page(
        &self,
        root: &str,
        parent: &str,
        after: Option<&str>,
        transfer: Option<&str>,
    ) -> Result<serde_json::Map<String, Value>> {
        let scope = transfer.unwrap_or(root);
        if parent != root
            && !self.members.get(root).is_some_and(|children| {
                children.iter().any(|child| {
                    child["blobId"] == parent
                        && child["kind"] == "page"
                        && (transfer.is_none() || child["intent"] == "new")
                })
            })
        {
            return Err("Invalid manifest parent".into());
        }
        let records = match self.members.get(parent) {
            Some(records) => records.as_slice(),
            None if transfer.is_some() => &[],
            None => return Err("Unknown manifest".into()),
        };
        let next_batch = records.len().div_ceil(256);
        // Only upload status accepts the last declared batch as a cursor.
        // That probe yields an empty page while declarations are in flight.
        let cursor_limit = if transfer.is_some() {
            next_batch
        } else {
            next_batch.saturating_sub(1)
        };
        let start = match after {
            None => 0,
            Some(cursor) => {
                let batch = cursor
                    .rsplit('.')
                    .next()
                    .and_then(|s| s.parse::<usize>().ok())
                    .ok_or("Invalid member cursor")?;
                if cursor != format!("{scope}.{parent}.{batch}") || batch >= cursor_limit {
                    return Err("Invalid member cursor".into());
                }
                (batch + 1) * 256
            }
        };
        let mut page = serde_json::Map::new();
        page.insert("parentId".into(), json!(parent));
        if transfer.is_some() {
            page.insert("nextBatch".into(), json!(next_batch));
        }
        let next =
            (records.len() > start + 256).then(|| format!("{scope}.{parent}.{}", start / 256));
        page.insert("after".into(), json!(next));
        let mut children = Vec::new();
        for item in records.iter().skip(start).take(256) {
            let id = item["blobId"].as_str().ok_or("Missing child ID")?;
            if transfer.is_some() {
                let mut child = item.clone();
                child["state"] = if self.objects.contains_key(id) {
                    json!("live")
                } else {
                    json!("missing")
                };
                children.push(child);
            } else {
                children
                    .push(json!({"blobId":id,"kind":item["kind"],"sizeBytes":item["sizeBytes"]}));
            }
        }
        page.insert("children".into(), Value::Array(children));
        Ok(page)
    }

    fn route(&mut self, req: &http::Request, body: Option<&Vec<u8>>) -> Result<Reply<Vec<u8>>> {
        let path = req
            .path()
            .strip_prefix("/v1/sync/")
            .ok_or("Unexpected endpoint")?;
        let (path, query) = path.split_once('?').unwrap_or((path, ""));
        let params: HashMap<_, _> = query.split('&').filter_map(|s| s.split_once('=')).collect();
        let parts = path.split('/').collect::<Vec<_>>();
        let headers = req.headers();
        let input = || {
            serde_json::from_str::<Value>(req.json_body().unwrap_or("")).map_err(|e| e.to_string())
        };
        if let Some(checksum) = headers.get("x-synch-cipher-sha256")
            && &digest(body.ok_or("Missing body")?) != checksum
        {
            return Err("Bad ciphertext checksum".into());
        }
        let value = match (req.method(), parts.as_slice()) {
            ("PUT", ["transfers", "batch"]) => self.put_batch(body.ok_or("Expected batch")?)?,
            ("POST", ["roots", "batch"]) => {
                return Ok(Reply::Ciphertext(self.get_batch(&input()?)?));
            }
            ("GET", ["roots", _, "objects", id]) => {
                return Ok(Reply::Ciphertext(self.object(id)?.to_vec()));
            }
            ("PUT", ["transfers", transfer]) => {
                let root = &headers["x-synch-root-id"];
                let status = if headers["x-synch-root-kind"] == "manifest" {
                    json!({"transferId": transfer, "phase":"open", "missingCount":1, "declaredMembers":0,
                        "expectedMembers":headers["x-synch-expected-members"].parse::<usize>().unwrap(),
                        "root":{"kind":"manifest","blobId":root,"state":"missing",
                        "sizeBytes":headers["x-synch-cipher-bytes"].parse::<usize>().unwrap()}})
                } else {
                    if let Some(bytes) = body {
                        self.objects.insert(root.clone(), bytes.clone());
                    }
                    sealed(transfer, root, self.object(root)?.len())
                };
                self.transfers.insert(transfer.to_string(), status.clone());
                status
            }
            ("PUT", ["transfers", transfer, "members", parent, batch]) => {
                let batch = batch.parse::<usize>().map_err(|e| e.to_string())?;
                let status = self
                    .transfers
                    .get_mut(*transfer)
                    .ok_or("Unknown transfer")?;
                let records = self.members.entry(parent.to_string()).or_default();
                if records.len() != batch * 256 {
                    return Err("Unexpected declaration order".into());
                }
                let mut missing = Vec::new();
                for child in input()?["children"]
                    .as_array()
                    .ok_or("No manifest children")?
                {
                    let id = child["blobId"].as_str().ok_or("Missing child")?.to_owned();
                    if !self.objects.contains_key(&id) {
                        missing.push(id);
                        status["missingCount"] =
                            json!(status["missingCount"].as_u64().unwrap() + 1);
                    }
                    records.push(child.clone());
                }
                if status["root"]["blobId"] == *parent {
                    status["declaredMembers"] = json!(records.len());
                }
                json!({"nextBatch":batch+1,"missingIds":missing})
            }
            ("PUT", ["transfers", transfer, "objects", id]) => {
                let status = self
                    .transfers
                    .get_mut(*transfer)
                    .ok_or("Unknown transfer")?;
                if self
                    .objects
                    .insert(id.to_string(), body.ok_or("Missing block")?.clone())
                    .is_none()
                {
                    status["missingCount"] = json!(
                        status["missingCount"]
                            .as_u64()
                            .unwrap()
                            .checked_sub(1)
                            .ok_or("Undeclared block")?
                    );
                }
                if status["root"]["blobId"] == *id {
                    status["root"]["state"] = json!("live");
                }
                let mut reply = status.clone();
                reply["objectState"] = json!("live");
                reply
            }
            ("POST", ["transfers", transfer, "seal"]) => {
                let status = self
                    .transfers
                    .get_mut(*transfer)
                    .ok_or("Unknown transfer")?;
                if status["missingCount"] != 0 {
                    return Err("Unfinished manifest".into());
                }
                status["phase"] = json!("sealed");
                status.clone()
            }
            ("DELETE", ["transfers", transfer]) => {
                self.transfers.remove(*transfer);
                return Ok(Reply::Empty);
            }
            ("GET", ["transfers", transfer]) => {
                let mut status = self
                    .transfers
                    .get(*transfer)
                    .ok_or_else(|| Error::Http("upload_not_found".into()))?
                    .clone();
                if status["root"]["kind"] == "manifest" {
                    let root = status["root"]["blobId"].as_str().ok_or("Missing root")?;
                    let parent = params.get("parentId").copied().unwrap_or(root);
                    let members = self.member_page(
                        root,
                        parent,
                        params.get("after").copied(),
                        Some(transfer),
                    )?;
                    status.as_object_mut().unwrap().extend(members);
                }
                status
            }
            ("PUT", ["roots", _, "reads", _]) => json!({}),
            ("DELETE", ["roots", _, "reads", _]) => return Ok(Reply::Empty),
            ("GET", ["roots", root, "members"]) => {
                let parent = params.get("parentId").copied().unwrap_or(root);
                Value::Object(self.member_page(root, parent, params.get("after").copied(), None)?)
            }
            _ => return Err(format!("Unsupported {} endpoint", req.method()).into()),
        };
        Ok(Reply::Json(value))
    }
}

fn sealed(transfer: &str, root: &str, size: usize) -> Value {
    json!({"transferId":transfer,"phase":"sealed","root":{"kind":"block","blobId":root,"sizeBytes":size,"state":"live"}})
}

#[cfg(feature = "correctness")]
fn record_commit(
    op: &crate::replay::events::Operation,
    server_cursor: u64,
    mutations: usize,
    reply: &Value,
) {
    use crate::replay::events::Receipt;
    // The sender may be replaying a receipt below the current server head.
    // Record the original acknowledgement and whether peers are notified.
    op.commit(
        server_cursor,
        reply["cursor"].as_u64(),
        reply["broadcastCursor"].as_u64(),
        mutations,
    );
    for item in reply["results"].as_array().into_iter().flatten() {
        let receipt = match item["status"].as_str() {
            Some("accepted") => match (item["revision"].as_u64(), item["cursor"].as_u64()) {
                (Some(revision), Some(cursor)) => Receipt::Accepted { revision, cursor },
                _ => Receipt::Invalid,
            },
            Some("rejected") if item["code"] == "stale_revision" => Receipt::Stale,
            Some("rejected") => Receipt::Rejected,
            _ => Receipt::Invalid,
        };
        op.receipt(receipt);
    }
}

fn decode<T: serde::de::DeserializeOwned>(
    mut span: crate::trace::Span<'_>,
    reply: Value,
) -> Result<T> {
    let decoded = span.check(serde_json::from_value(reply).map_err(|e| e.to_string().into()));
    span.complete(0);
    decoded
}

impl Device {
    /// Check the local checkpoint against the authoritative revisions and
    /// encrypted roots. Snapshot reads stay outside the measured transfer.
    pub fn verify_synced(&self, hashes: &BTreeMap<String, String>) -> Result<()> {
        let remote = self.remote.borrow();
        self.store.verify(hashes, remote.cursor)?;
        let files = self.vault.files.borrow();
        #[cfg(feature = "api")]
        if let Some(server) = &remote.engine {
            return self.store.verify_heads(&server.heads()?, &files);
        }
        self.store.verify_heads(remote.heads.values(), &files)
    }

    fn page_reply(&self, request: &Request) -> Result<Value> {
        let remote = self.remote.borrow();
        #[cfg(feature = "api")]
        if let Some(server) = &remote.engine {
            return server.call(self.peer, json!({"op":"list","data":request}));
        }
        remote.page(request)
    }

    fn commit_reply(&self, messages: &Value) -> Result<Value> {
        let mut remote = self.remote.borrow_mut();
        #[cfg(feature = "api")]
        if let Some(server) = &remote.engine {
            let reply = server.call(
                self.peer,
                json!({"op":"commit","data":{"mutations":messages}}),
            )?;
            // A receipt replay acknowledges its original cursor even if a
            // different device has committed a newer head in the meantime.
            let acknowledged = reply["cursor"].as_u64().ok_or("missing server cursor")?;
            remote.cursor = remote.cursor.max(acknowledged);
            // Follow the server's broadcast decision independently of the
            // sender's receipt, even if the reply is lost in transit.
            #[cfg(feature = "correctness")]
            if let Some(cursor) = broadcast_cursor(&reply)? {
                remote.subscribers.publish(self.peer, cursor);
            }
            remote.stale_rejections += stale(&reply);
            return Ok(reply);
        }
        let results = messages
            .as_array()
            .unwrap()
            .iter()
            .map(|m| remote.commit(m))
            .collect::<Result<Vec<_>>>()?;
        Ok(json!({"results":results}))
    }

    fn transfer_reply(
        &self,
        request: &http::Request,
        body: Option<&Vec<u8>>,
    ) -> Result<(u16, Reply<Vec<u8>>)> {
        let mut remote = self.remote.borrow_mut();
        #[cfg(feature = "api")]
        if let Some(server) = &remote.engine {
            let reply = server.http(self.peer, request, body);
            remote.stale_rejections += match &reply {
                Ok((_, Reply::Json(value))) => stale(value),
                Err(e) if e.code() == Some("stale_revision") => 1,
                _ => 0,
            };
            return reply;
        }
        let reply = remote.route(request, body)?;
        Ok((
            if matches!(reply, Reply::Empty) {
                204
            } else {
                200
            },
            reply,
        ))
    }

    pub async fn list_page(&self, request: &Request) -> Result<Page> {
        let mut span = self.clock.span(Kind::Page);
        self.stats().borrow_mut().page_requests += 1;
        span.check(self.clock.boundary(crate::Fault::NetworkError).await)?;
        let page = if self.clock.modeled_server() {
            self.clock.request(json_size(request), 0).await;
            self.clock.process(false).await;
            let page = span.check(self.page_reply(request))?;
            self.clock
                .wait(Lane::Download, json_size(&page) as f64)
                .await;
            page
        } else {
            // Preserve the explorer's original snapshot point and ordering.
            let page = span.check(self.page_reply(request))?;
            self.clock
                .request(json_size(request), json_size(&page))
                .await;
            page
        };
        decode(span, page)
    }

    pub async fn commit_items(&self, items: &[V3Mutation<'_>]) -> Result<BatchReply> {
        #[cfg(feature = "correctness")]
        self.clock.1.pause(crate::control::Boundary::Commit).await;
        let mut span = self.clock.span(Kind::Commit);
        self.stats().borrow_mut().commit_attempts += 1;
        let messages = span.check(serde_json::to_value(items).map_err(|e| e.to_string().into()))?;
        self.clock.request(json_size(&messages), 0).await;
        span.check(self.clock.boundary(crate::Fault::NetworkError).await)?;
        let note = messages
            .as_array()
            .unwrap()
            .iter()
            .any(|item| self.store.note(item["entryId"].as_str().unwrap()));
        self.clock.process(true).await;
        let result = span.check(self.commit_reply(&messages))?;
        #[cfg(feature = "correctness")]
        if let Some(op) = &span.operation {
            record_commit(op, self.remote.borrow().cursor, items.len(), &result);
        }
        span.check(self.clock.boundary(crate::Fault::AfterCommit).await)?;
        self.clock
            .wait(Lane::Download, json_size(&result) as f64)
            .await;
        let mut stats = self.stats().borrow_mut();
        stats.commits.push(items.len());
        if note {
            stats
                .first_note_commit_ack_ms
                .get_or_insert(self.clock.elapsed());
        }
        decode(span, result)
    }
}

impl http::Host for Device {
    type Bytes = Vec<u8>;
    type Error = Error;
    fn invalid(message: &'static str) -> Error {
        message.into()
    }
    async fn execute(
        &self,
        request: &http::Request,
        body: Option<&Vec<u8>>,
        _hold: Hold,
        check: Box<dyn Fn() -> Result<()>>,
    ) -> Result<(u16, Reply<Vec<u8>>)> {
        check()?;
        // Count requests at dispatch, including work cancelled by a restart.
        // Only complete ciphertext bodies contribute to the byte counters.
        let kind = {
            let mut stats = self.stats().borrow_mut();
            stats.http_requests += 1;
            if body.is_some() {
                stats.upload_requests += 1;
                Kind::Upload
            } else if request.path().ends_with("/roots/batch")
                || request.method() == "GET" && request.path().contains("/objects/")
            {
                stats.download_requests += 1;
                Kind::Download
            } else {
                Kind::Control
            }
        };
        let mut span = self.clock.span(kind);
        let _request_buffer = span.check(self.clock.buffer(body.map_or(0, Vec::len)))?;
        #[cfg(feature = "correctness")]
        if body.is_some() {
            self.clock.1.pause(crate::control::Boundary::Upload).await;
        }
        let upload = body.map_or_else(|| request.json_body().map_or(0, str::len), Vec::len);
        if body.is_some() && self.clock.1.claim_upload() {
            let partial = upload.div_ceil(2);
            self.clock.upload_body(partial).await;
            self.clock.1.stop_upload(&self.clock).await;
        }
        if body.is_some() {
            self.clock.upload_body(upload).await;
        } else {
            self.clock.request(upload, 0).await;
        }
        span.check(self.clock.boundary(crate::Fault::NetworkError).await)?;
        self.clock.process(kind != Kind::Control).await;
        let (status, reply) = span.check(self.transfer_reply(request, body))?;
        #[cfg(feature = "correctness")]
        if let Some(op) = &span.operation {
            op.reply(status);
        }
        #[cfg(feature = "correctness")]
        if matches!(reply, Reply::Ciphertext(_)) {
            self.clock.1.pause(crate::control::Boundary::Download).await;
        }
        #[cfg(feature = "correctness")]
        if body.is_some() {
            self.clock.1.pause(crate::control::Boundary::Uploaded).await;
        }
        let size = match &reply {
            Reply::Empty => 0,
            Reply::Ciphertext(bytes) => bytes.len(),
            Reply::Json(value) => json_size(value),
        };
        let _response_buffer = if matches!(reply, Reply::Ciphertext(_)) {
            span.check(self.clock.buffer(size))?
        } else {
            None
        };
        if matches!(reply, Reply::Ciphertext(_)) {
            self.clock.download_body(size).await;
        } else {
            self.clock.wait(Lane::Download, size as f64).await;
        }
        let mut stats = self.stats().borrow_mut();
        if let Some(data) = body {
            stats.uploaded_bytes += data.len();
            stats
                .transfers
                .push(if request.path().ends_with("/transfers/batch") {
                    u16::from_be_bytes(data[4..6].try_into().unwrap()) as usize
                } else {
                    1
                });
        }
        if let Reply::Ciphertext(bytes) = &reply {
            stats.downloaded_bytes += bytes.len();
            stats
                .transfers
                .push(if request.path().ends_with("/roots/batch") {
                    u16::from_be_bytes(bytes[4..6].try_into().unwrap()) as usize
                } else {
                    1
                });
        }
        span.complete(body.map_or_else(
            || {
                if matches!(reply, Reply::Ciphertext(_)) {
                    size
                } else {
                    0
                }
            },
            Vec::len,
        ));
        Ok((status, reply))
    }
}

#[cfg(feature = "api")]
fn stale(reply: &Value) -> usize {
    reply["results"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|r| r["code"] == "stale_revision")
        .count()
}

#[cfg(test)]
#[test]
fn member_status_pages_keep_transfer_and_lease_cursors_separate() -> Result<()> {
    let mut remote = Remote::default();
    remote.members.insert(
        "root".into(),
        (0..257)
            .map(|i| json!({"blobId":i.to_string(),"kind":"block","sizeBytes":10}))
            .collect(),
    );
    remote.objects.insert("256".into(), vec![0; 10]);
    let transfer = Some("upload");
    let first = remote.member_page("root", "root", None, transfer)?;
    assert_eq!(first["nextBatch"], 2);
    assert_eq!(first["after"], "upload.root.0");
    assert_eq!(first["children"][0]["state"], "missing");
    assert_eq!(first["children"].as_array().unwrap().len(), 256);
    let last = remote.member_page("root", "root", Some("upload.root.0"), transfer)?;
    assert_eq!(last["children"][0]["state"], "live");
    assert!(last["after"].is_null());
    assert!(
        remote
            .member_page("root", "root", Some("upload.root.0"), None)
            .is_err()
    );
    let leased = remote.member_page("root", "root", Some("root.root.0"), None)?;
    assert!(leased["children"][0].get("state").is_none());
    remote.members.get_mut("root").unwrap().pop();
    let tail = remote.member_page("root", "root", Some("upload.root.0"), transfer)?;
    assert_eq!(tail["nextBatch"], 1);
    assert_eq!(tail["children"], json!([]));
    assert!(tail["after"].is_null());
    assert!(
        remote
            .member_page("root", "root", Some("root.root.0"), None)
            .is_err()
    );
    Ok(())
}

#[test]
fn upload_status_permits_only_the_root_and_its_own_declared_pages() -> Result<()> {
    let mut remote = Remote::default();
    let transfer = Some("upload");
    let empty = remote.member_page("root", "root", None, transfer)?;
    assert_eq!(empty["nextBatch"], 0);
    assert!(
        remote
            .member_page("root", "root", Some("upload.root.0"), transfer)
            .is_err()
    );
    remote.members.insert(
        "root".into(),
        vec![
            json!({"blobId":"new", "kind":"page","intent":"new"}),
            json!({"blobId":"old", "kind":"page","intent":"reuse"}),
        ],
    );
    for id in ["unknown", "old"] {
        assert!(remote.member_page("root", id, None, transfer).is_err());
    }
    let page = remote.member_page("root", "new", None, transfer)?;
    assert_eq!(page["children"], json!([]));
    Ok(())
}

#[cfg(all(test, feature = "correctness"))]
#[test]
fn acknowledgements_and_broadcasts_have_independent_cursors() -> Result<()> {
    assert_eq!(
        broadcast_cursor(&json!({"cursor": 3, "broadcastCursor": null}))?,
        None
    );
    assert_eq!(
        broadcast_cursor(&json!({"cursor": 3, "broadcastCursor": 3}))?,
        Some(3)
    );
    assert!(broadcast_cursor(&json!({"cursor": 3})).is_err());
    assert!(broadcast_cursor(&json!({"cursor": 3, "broadcastCursor": false})).is_err());
    Ok(())
}

#[test]
fn remote_selection_is_explicit_and_feature_checked() {
    use serde_json::from_str;
    assert_eq!(
        from_str::<RemoteKind>(r#""memory""#).unwrap(),
        RemoteKind::Memory
    );
    assert_eq!(
        from_str::<RemoteKind>(r#""api""#).is_ok(),
        cfg!(feature = "api")
    );
    assert!(from_str::<RemoteKind>(r#""cloudflare""#).is_err());
}

#[cfg(all(test, feature = "correctness"))]
#[test]
fn replayed_acknowledgements_are_distinct_from_the_latest_head_and_broadcast() {
    use crate::{
        clock::Clock,
        replay::events::{Event, Problem, Receipt, Recording, Status},
    };
    let clock = Clock::new(&Default::default());
    let log = Recording::default();
    clock.record_execution(log.clone(), 2);
    for broadcast in [None, Some(3)] {
        let span = clock.span(Kind::Commit);
        let reply = json!({"cursor":3, "broadcastCursor":broadcast, "results":[
            {"status":"accepted","cursor":3,"revision":1},
            {"status":"rejected","code":"stale_revision"}
        ]});
        record_commit(span.operation.as_ref().unwrap(), 4, 2, &reply);
        span.complete(0);
    }
    // A complete transport can still supply an invalid application response.
    assert!(decode::<Page>(clock.span(Kind::Page), json!({"invalid":true})).is_err());
    let events = log.take();
    let mut commits = 0;
    for event in &events {
        if let Event::Commit {
            operation,
            server_cursor,
            acknowledged,
            broadcast,
            mutations,
        } = *event
        {
            assert_eq!((server_cursor, acknowledged, mutations), (4, Some(3), 2));
            assert_eq!(broadcast, [None, Some(3)][commits]);
            assert!(events.contains(&Event::Receipt(
                operation,
                Receipt::Accepted {
                    revision: 1,
                    cursor: 3
                }
            )));
            assert!(events.contains(&Event::Receipt(operation, Receipt::Stale)));
            commits += 1;
        }
    }
    assert_eq!(commits, 2);
    assert!(matches!(
        events.last(),
        Some(Event::Finished(_, Status::Failed(Problem::Other)))
    ));
}
