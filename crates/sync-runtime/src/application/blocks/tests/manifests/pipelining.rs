use super::*;
use crate::memory::{ResourceLimits, ResourceProfile};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use std::{
    cell::{Cell, RefCell},
    collections::{BTreeMap, BTreeSet},
    future::poll_fn,
    pin::pin,
    rc::Rc,
    task::{Context, Poll, Wake, Waker},
};
use sync_content::v3::{
    Block, FileDigest, Id, KeyVersion, MIN_BLOCK, Manifest, Members, TARGET_BLOCK,
    plan::{self, Origin},
};
use sync_platform::{AES_GCM_NONCE_BYTES, AES_GCM_TAG_BYTES, Crypto};
use zeroize::Zeroizing;

/// Deterministic virtual-time single-threaded async runtime.
/// Overlapping HTTP delays advance concurrently in simulated milliseconds.
#[derive(Default)]
struct VirtualClock {
    now_ms: Cell<u64>,
    seq: Cell<u64>,
    timers: RefCell<Vec<(u64, u64, Waker)>>,
}

impl VirtualClock {
    fn now(&self) -> u64 {
        self.now_ms.get()
    }

    fn advance(&self, ms: u64) {
        self.now_ms.set(self.now_ms.get() + ms);
    }

    async fn sleep(&self, ms: u64) {
        if ms == 0 {
            // Still yield one poll so concurrent futures in FuturesOrdered /
            // FuturesUnordered can all enter in-flight state simultaneously.
            let yielded = Cell::new(false);
            poll_fn(|cx| {
                if yielded.replace(true) {
                    Poll::Ready(())
                } else {
                    let seq = self.seq.replace(self.seq.get() + 1);
                    self.timers
                        .borrow_mut()
                        .push((self.now_ms.get(), seq, cx.waker().clone()));
                    Poll::Pending
                }
            })
            .await;
            return;
        }
        let target = self.now_ms.get() + ms;
        let seq = self.seq.replace(self.seq.get() + 1);
        poll_fn(|cx| {
            if self.now_ms.get() >= target {
                Poll::Ready(())
            } else {
                self.timers
                    .borrow_mut()
                    .push((target, seq, cx.waker().clone()));
                Poll::Pending
            }
        })
        .await;
    }

    fn run<F: Future>(&self, future: F) -> F::Output {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        struct FlagWake(AtomicBool);
        impl Wake for FlagWake {
            fn wake(self: Arc<Self>) {
                self.0.store(true, Ordering::Relaxed);
            }
            fn wake_by_ref(self: &Arc<Self>) {
                self.0.store(true, Ordering::Relaxed);
            }
        }
        let flag = Arc::new(FlagWake(AtomicBool::new(false)));
        let waker = Waker::from(flag.clone());
        let mut cx = Context::from_waker(&waker);
        let mut future = pin!(future);
        loop {
            flag.0.store(false, Ordering::Relaxed);
            if let Poll::Ready(output) = future.as_mut().poll(&mut cx) {
                return output;
            }
            if flag.0.load(Ordering::Relaxed) {
                continue;
            }
            let mut timers = self.timers.borrow_mut();
            assert!(
                !timers.is_empty(),
                "VirtualClock deadlock: future returned Pending with no timers"
            );
            timers.sort_by_key(|(at, seq, _)| (*at, *seq));
            let next_at = timers[0].0;
            if next_at > self.now_ms.get() {
                self.now_ms.set(next_at);
            }
            let ready_count = timers
                .iter()
                .take_while(|(at, _, _)| *at <= self.now_ms.get())
                .count();
            let ready: Vec<_> = timers.drain(..ready_count).collect();
            drop(timers);
            for (_, _, w) in ready {
                w.wake();
            }
        }
    }
}

/// Fast deterministic test cipher implementing `sync_platform::Crypto` so a
/// full 50-block (200 MiB) manifest runs rapidly even in unoptimized debug builds
/// while exercising the exact v3 envelope, nonce, AAD, and SHA-256 paths.
#[derive(Clone, Default)]
struct FastCrypto {
    rng: Rc<Cell<u64>>,
}

impl Crypto for FastCrypto {
    type Error = String;
    type Bytes = Vec<u8>;
    type Secret = Zeroizing<Vec<u8>>;
    type Key = [u8; 32];

    async fn derive_aes_key(
        &self,
        secret: &Self::Secret,
        info: &str,
    ) -> Result<Self::Key, Self::Error> {
        let mut h = Sha256::new();
        h.update(secret.as_slice());
        h.update(info.as_bytes());
        Ok(h.finalize().into())
    }

    async fn seal(
        &self,
        key: &Self::Key,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        header: &[u8],
        plaintext: &Self::Bytes,
    ) -> Result<Self::Bytes, Self::Error> {
        let mask = key[0] ^ nonce[0];
        let mut out = Vec::with_capacity(header.len() + plaintext.len() + AES_GCM_TAG_BYTES);
        out.extend_from_slice(header);
        let body_start = out.len();
        out.extend_from_slice(plaintext);
        let prefix = plaintext.len().min(64);
        for b in &mut out[body_start..body_start + prefix] {
            *b ^= mask;
        }
        // 16-byte authentication tag binding key, nonce, aad, and length.
        let mut tag = Sha256::new();
        tag.update(key);
        tag.update(nonce);
        tag.update(aad);
        tag.update((plaintext.len() as u64).to_le_bytes());
        let digest: [u8; 32] = tag.finalize().into();
        out.extend_from_slice(&digest[..AES_GCM_TAG_BYTES]);
        Ok(out)
    }

    async fn open(
        &self,
        key: &Self::Key,
        nonce: &[u8; AES_GCM_NONCE_BYTES],
        aad: &[u8],
        sealed: &Self::Bytes,
        start: usize,
    ) -> Result<Self::Bytes, Self::Error> {
        if sealed.len() < start + AES_GCM_TAG_BYTES {
            return Err("short ciphertext".into());
        }
        let body = &sealed[start..sealed.len() - AES_GCM_TAG_BYTES];
        let given_tag = &sealed[sealed.len() - AES_GCM_TAG_BYTES..];
        let mut tag = Sha256::new();
        tag.update(key);
        tag.update(nonce);
        tag.update(aad);
        tag.update((body.len() as u64).to_le_bytes());
        let digest: [u8; 32] = tag.finalize().into();
        if given_tag != &digest[..AES_GCM_TAG_BYTES] {
            return Err("invalid tag".into());
        }
        let mask = key[0] ^ nonce[0];
        let mut plain = body.to_vec();
        let prefix = plain.len().min(64);
        for b in &mut plain[..prefix] {
            *b ^= mask;
        }
        Ok(plain)
    }

    fn random(&self, out: &mut [u8]) -> Result<(), Self::Error> {
        let mut x = self.rng.get().wrapping_add(1);
        for chunk in out.chunks_mut(8) {
            x = x
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let bytes = x.to_le_bytes();
            chunk.copy_from_slice(&bytes[..chunk.len()]);
        }
        self.rng.set(x);
        Ok(())
    }
}

struct InFlightGuard<'a> {
    counter: &'a Cell<usize>,
}
impl Drop for InFlightGuard<'_> {
    fn drop(&mut self) {
        self.counter.set(self.counter.get() - 1);
    }
}

fn enter_flight<'a>(current: &'a Cell<usize>, peak: &Cell<usize>) -> InFlightGuard<'a> {
    let n = current.get() + 1;
    current.set(n);
    if n > peak.get() {
        peak.set(n);
    }
    InFlightGuard { counter: current }
}

/// Deterministic synthetic N-block manifest source + streaming sink that does not
/// keep the entire 200 MiB file in RAM, exercising `Reader::Ranges` and
/// `Sink::Private` streaming paths.
struct SyntheticFile {
    block_count: usize,
    block_size: usize,
    blocks: Vec<Block>,
    file: FileDigest,
}

impl SyntheticFile {
    fn new(block_count: usize, block_size: usize) -> Self {
        let mut file_hash = Sha256::new();
        let mut blocks = Vec::with_capacity(block_count);
        for i in 0..block_count {
            let data = Self::block_bytes(i, block_size);
            file_hash.update(&data);
            blocks.push(Block {
                id: id(1000 + i as u32),
                length: block_size as u32,
                sha256: FileDigest::of(&data).sha256,
            });
        }
        let file = FileDigest {
            length: (block_count * block_size) as u64,
            sha256: file_hash.finalize().into(),
        };
        Self {
            block_count,
            block_size,
            blocks,
            file,
        }
    }

    fn block_bytes(index: usize, block_size: usize) -> Vec<u8> {
        let mut buf = vec![(index as u8).wrapping_mul(31).wrapping_add(7); block_size];
        let tag = (index as u32).to_le_bytes();
        buf[..4].copy_from_slice(&tag);
        buf
    }
}

struct SyntheticSource {
    file: Rc<SyntheticFile>,
    root_id: Cell<Id>,
    id_offset: u32,
}

impl manifest::Source for SyntheticSource {
    type Error = String;
    type Bytes = Vec<u8>;

    async fn plan(
        &mut self,
        scope: plan::Scope,
        _previous: Option<plan::Previous<'_>>,
    ) -> Result<plan::Root, String> {
        let blocks: Vec<Block> = self
            .file
            .blocks
            .iter()
            .enumerate()
            .map(|(i, b)| Block {
                id: id(self.id_offset + i as u32),
                length: b.length,
                sha256: b.sha256,
            })
            .collect();
        Ok(plan::Root::Manifest {
            id: self.root_id.get(),
            origins: vec![Origin::Fresh; self.file.block_count],
            manifest: Manifest::new(
                scope.key_version,
                self.file.file,
                self.file.block_count as u32,
                Members::Blocks(blocks),
            )?,
        })
    }

    async fn page(&self, _key: Id) -> Result<manifest::PagePlan, String> {
        Err("unexpected page".into())
    }

    async fn read(&self, offset: u64, length: u32) -> Result<Vec<u8>, String> {
        let idx = (offset / self.file.block_size as u64) as usize;
        assert_eq!(offset % self.file.block_size as u64, 0);
        assert_eq!(length as usize, self.file.block_size);
        Ok(SyntheticFile::block_bytes(idx, self.file.block_size))
    }

    async fn remember(&mut self, _id: Id, _page: sync_content::v3::Page) -> Result<bool, String> {
        Ok(true)
    }

    async fn check(&self) -> Result<(), String> {
        Ok(())
    }

    fn release_bytes(&mut self) {}
}

struct HashSink {
    hash: Sha256,
    length: u64,
    out_digest: Rc<RefCell<Option<[u8; 32]>>>,
}

impl manifest::Stage<PipeClient> for HashSink {
    async fn index(self, _records: &[Block]) -> Result<Self, String> {
        Ok(self)
    }

    async fn append(mut self, bytes: Vec<u8>) -> Result<Self, String> {
        self.hash.update(&bytes);
        self.length += bytes.len() as u64;
        Ok(self)
    }

    async fn publish(
        self,
        _host: &PipeClient,
        _path: &str,
        _expected: Option<&str>,
        _operation: Id,
        journal: impl Future<Output = Result<bool, String>>,
    ) -> Result<bool, String> {
        if !journal.await? {
            return Ok(false);
        }
        *self.out_digest.borrow_mut() = Some(self.hash.finalize().into());
        Ok(true)
    }
}

#[derive(Default)]
struct PipeServer {
    clock: VirtualClock,
    rtt_ms: Cell<u64>,
    objects: RefCell<BTreeMap<Id, Vec<u8>>>,
    members: RefCell<BTreeMap<Id, Vec<Value>>>,
    status: RefCell<Value>,
    commit: RefCell<Value>,
    lease: RefCell<Option<String>>,
    renewals: Cell<usize>,
    expires: Cell<u64>,
    cancelled: Cell<bool>,
    in_flight_gets: Cell<usize>,
    peak_in_flight_gets: Cell<usize>,
    in_flight_puts: Cell<usize>,
    peak_in_flight_puts: Cell<usize>,
    in_flight_http: Cell<usize>,
    peak_in_flight_http: Cell<usize>,
    /// Optional fault injection on the Nth block PUT (1-indexed).
    fail_put_at: Cell<usize>,
    put_attempts: Cell<usize>,
    /// Optional fault injection on the Nth block GET (1-indexed).
    fail_get_at: Cell<usize>,
    get_attempts: Cell<usize>,
    /// Optional status error injection (used to stop inline retry on PUT failure).
    status_error: Cell<Option<&'static str>>,
    /// Record every ciphertext body ever received for a given blobId.
    seen_bodies: RefCell<BTreeMap<Id, Vec<Vec<u8>>>>,
    /// Advance virtual clock by this amount on the Nth block GET (for lease renewal test).
    jump_clock_on_get: Cell<Option<(usize, u64)>>,
}

impl PipeServer {
    fn reset_peaks(&self) {
        self.peak_in_flight_gets.set(0);
        self.peak_in_flight_puts.set(0);
        self.peak_in_flight_http.set(0);
    }

    fn remote(&self) -> Remote {
        let mut value = self.commit.borrow().clone();
        value["revision"] = json!(value["baseRevision"].as_u64().unwrap() + 1);
        value["rootCipherBytes"] = self.status.borrow()["root"]["sizeBytes"].clone();
        value["updatedAt"] = json!(910);
        value["deleted"] = json!(false);
        serde_json::from_value(value).unwrap()
    }
}

struct PipeDevice {
    server: Rc<PipeServer>,
    file: Rc<SyntheticFile>,
    writer: MemoryWriter,
    budget: ByteBudget<Vec<u8>, String>,
    stages: Option<StageQueue<Vec<u8>, String>>,
    cipher: Cipher<FastCrypto>,
    cache: Rc<crate::memory::RetryCache<Vec<u8>, String>>,
    next_id: Cell<u32>,
    tables: Memory,
    coordinator: Coordinator,
    downloaded_digest: Rc<RefCell<Option<[u8; 32]>>>,
}

#[derive(Clone)]
struct PipeClient(Rc<PipeDevice>);

impl PipeClient {
    fn new(
        server: &Rc<PipeServer>,
        file: &Rc<SyntheticFile>,
        budget: ByteBudget<Vec<u8>, String>,
        cache_bytes: u64,
    ) -> Self {
        let writer = MemoryWriter::default();
        writer.conditional.set(true);
        Self(Rc::new(PipeDevice {
            server: server.clone(),
            file: file.clone(),
            writer,
            stages: budget.stages(),
            cache: Rc::new(budget.create_cache(cache_bytes).unwrap()),
            budget,
            cipher: Cipher::new(FastCrypto::default(), Zeroizing::new(vec![1; 32])),
            next_id: Cell::new(200),
            tables: Memory::default(),
            coordinator: Coordinator::default(),
            downloaded_digest: Rc::default(),
        }))
    }

    fn blocks(&self) -> Blocks<'_, Self, Memory> {
        Blocks {
            batches: None,
            grant: None,
            note_queued: None,
            generation: self.stages().and_then(StageQueue::generation),
            pipeline: None,
            host: self.clone(),
            tables: &self.0.tables,
            rejections: self,
            coordinator: &self.0.coordinator,
            vault: id(1),
            version: KeyVersion::MIN,
        }
    }
}

impl receipt::Rejections<String> for PipeClient {
    fn hold(
        &self,
        _marker: crate::pull::Marker,
    ) -> futures_util::future::LocalBoxFuture<'_, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

impl Host for PipeClient {
    type Error = String;
    type Bytes = Vec<u8>;
    type Writer = MemoryWriter;
    type Crypto = FastCrypto;
    type Http = Self;

    fn invalid(message: &str) -> String {
        message.into()
    }
    async fn list(
        &self,
        _: &crate::pull::Request,
    ) -> Result<crate::application::blocks::Page, String> {
        Err("unused".into())
    }
    fn server_code(error: &String) -> Option<String> {
        Some(error.clone())
    }
    fn transfer_missing(error: &String) -> bool {
        error == "upload_not_found"
    }
    fn transfer_closed(error: &String) -> bool {
        error == "upload_closed" || error == "upload_expired"
    }
    fn cache(&self) -> Result<Rc<crate::memory::RetryCache<Vec<u8>, String>>, String> {
        Ok(self.0.cache.clone())
    }
    fn rejected(&self, e: ServerRejection) -> String {
        e.code
    }
    fn batch_error(code: String) -> String {
        code
    }
    fn uuid(&self) -> Result<Id, String> {
        Ok(id(self.0.next_id.replace(self.0.next_id.get() + 1)))
    }
    fn now(&self) -> f64 {
        self.0.server.clock.now() as f64
    }
    fn writer(&self) -> &MemoryWriter {
        &self.0.writer
    }
    fn http(&self) -> &Self {
        self
    }
    fn cleanup(&self, task: impl Future<Output = ()> + 'static) {
        self.0.server.clock.run(task)
    }
    fn stages(&self) -> Option<&StageQueue<Vec<u8>, String>> {
        self.0.stages.as_ref()
    }
    fn budget(&self) -> &ByteBudget<Vec<u8>, String> {
        &self.0.budget
    }
    fn cipher(&self) -> &Cipher<FastCrypto> {
        &self.0.cipher
    }
    fn cancellation_session(&self) -> Result<NegotiatedSession, String> {
        self.session("", true)
    }
    fn session(&self, _: &str, _: bool) -> Result<NegotiatedSession, String> {
        Ok(NegotiatedSession {
            capabilities: Capabilities {
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: false,
                block_put_batch: None,
                block_get_batch: None,
            },
            protocol: SyncProtocol::V3,
        })
    }
    async fn exclusion(&self, _: &str) -> Result<rules::Exclusion, String> {
        Ok(rules::Exclusion::Rule(false))
    }
    fn reader(&self) -> Option<manifest::Reader> {
        Some(manifest::Reader::Ranges)
    }
    fn writes(&self, _: &str) -> manifest::Writes {
        manifest::Writes {
            create: true,
            replace_text: true,
            replace_binary: true,
            manifest: Some(manifest::Sink::Private {
                create: true,
                replace: true,
            }),
            rename: true,
            remove: true,
        }
    }
    async fn source(&self, _: &str) -> Result<Vec<u8>, String> {
        Err("unused".into())
    }
    async fn begin_download(
        &self,
        _grant: &crate::memory::ContentReservation<Vec<u8>, String>,
        _path: &str,
        _file: FileDigest,
        _replacing: bool,
    ) -> Result<impl manifest::Stage<Self>, String> {
        Ok(HashSink {
            hash: Sha256::new(),
            length: 0,
            out_digest: self.0.downloaded_digest.clone(),
        })
    }
    async fn upload_source(
        &self,
        _grant: &crate::memory::ContentReservation<Vec<u8>, String>,
        _path: &str,
        _expected: FileDigest,
    ) -> Result<impl manifest::Source<Error = String, Bytes = Vec<u8>>, String> {
        let root_id = self.uuid()?;
        let id_offset = if self.0.server.cancelled.get() {
            2000
        } else {
            1000
        };
        Ok(SyntheticSource {
            file: self.0.file.clone(),
            root_id: Cell::new(root_id),
            id_offset,
        })
    }
    async fn commit_batch(&self, items: &[V3Mutation<'_>]) -> Result<BatchReply, String> {
        let [item] = items else { panic!() };
        let m = serde_json::to_value(item).unwrap();
        let revision = m["baseRevision"].as_u64().unwrap() + 1;
        let ack = json!({
            "status": "accepted",
            "entryId": m["entryId"],
            "mutationId": m["mutationId"],
            "revision": revision,
            "cursor": 33,
        });
        self.0.server.commit.replace(m);
        Ok(serde_json::from_value(json!({ "results": [ack] })).unwrap())
    }
}

impl http::Host for PipeClient {
    type Error = String;
    type Bytes = Vec<u8>;

    fn invalid(message: &'static str) -> String {
        message.into()
    }

    async fn execute(
        &self,
        r: &http::Request,
        body: Option<&Vec<u8>>,
        _hold: Hold,
        check: Box<dyn Fn() -> Result<(), String>>,
    ) -> Result<(u16, Reply<Vec<u8>>), String> {
        check()?;
        let s = &self.0.server;
        let path = r.path().split('?').next().unwrap();
        let parts: Vec<_> = path.split('/').collect();
        let h = r.headers();

        let _http_guard = enter_flight(&s.in_flight_http, &s.peak_in_flight_http);

        match (r.method(), parts[3], parts.get(5).copied()) {
            ("PUT", "roots", Some("reads")) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                if let Some(active) = s.lease.replace(Some(path.to_owned())) {
                    assert_eq!(active, path);
                    assert!(s.clock.now() < s.expires.get());
                    s.renewals.set(s.renewals.get() + 1);
                }
                s.expires.set(s.clock.now() + 900_000);
                Ok((200, Reply::Json(json!({}))))
            }
            ("DELETE", "roots", Some("reads")) => {
                assert_eq!(s.lease.take().as_deref(), Some(path));
                Ok((204, Reply::Empty))
            }
            ("GET", "roots", Some("members")) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                let params: BTreeMap<_, _> = r
                    .path()
                    .split_once('?')
                    .unwrap()
                    .1
                    .split('&')
                    .map(|p| p.split_once('=').unwrap())
                    .collect();
                let parent: Id = params
                    .get("parentId")
                    .copied()
                    .unwrap_or(parts[4])
                    .parse()
                    .unwrap();
                let root = parts[4];
                let batch = params.get("after").map_or(0, |v| {
                    v.rsplit('.').next().unwrap().parse::<usize>().unwrap() + 1
                });
                let rows = s.members.borrow();
                let records = &rows[&parent];
                let children = records
                    .iter()
                    .skip(batch * 256)
                    .take(256)
                    .map(|v| {
                        json!({"blobId": v["blobId"], "kind": v["kind"], "sizeBytes": v["sizeBytes"]})
                    })
                    .collect::<Vec<_>>();
                let after =
                    (records.len() > (batch + 1) * 256).then(|| format!("{root}.{parent}.{batch}"));
                Ok((
                    200,
                    Reply::Json(json!({"parentId": parent, "children": children, "after": after})),
                ))
            }
            ("GET", "roots", Some("objects")) => {
                let object: Id = parts[6].parse().unwrap();
                let is_block = s.status.borrow()["root"]["blobId"] != parts[6];
                let _get_guard =
                    is_block.then(|| enter_flight(&s.in_flight_gets, &s.peak_in_flight_gets));
                let attempt = if is_block {
                    let n = s.get_attempts.get() + 1;
                    s.get_attempts.set(n);
                    n
                } else {
                    0
                };
                if is_block
                    && let Some((at, jump_ms)) = s.jump_clock_on_get.get()
                    && attempt == at
                {
                    s.jump_clock_on_get.set(None);
                    s.clock.advance(jump_ms);
                }
                s.clock.sleep(s.rtt_ms.get()).await;
                if is_block && s.fail_get_at.get() == attempt {
                    return Err("injected get error".into());
                }
                if s.clock.now() >= s.expires.get() {
                    return Err("read_expired".into());
                }
                let bytes = s.objects.borrow()[&object].clone();
                Ok((200, Reply::Ciphertext(bytes)))
            }
            ("PUT", "transfers", None) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                s.members.borrow_mut().clear();
                let mut status = s.status.borrow_mut();
                *status = json!({
                    "transferId": parts[4],
                    "phase": "open",
                    "declaredMembers": 0,
                    "missingCount": 1,
                    "expectedMembers": h["x-synch-expected-members"].parse::<usize>().unwrap(),
                    "root": {
                        "blobId": h["x-synch-root-id"],
                        "kind": "manifest",
                        "state": "missing",
                        "sizeBytes": h["x-synch-cipher-bytes"].parse::<usize>().unwrap()
                    }
                });
                Ok((200, Reply::Json(status.clone())))
            }
            ("PUT", "transfers", Some("members")) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                let parent: Id = parts[6].parse().unwrap();
                let batch: usize = parts[7].parse().unwrap();
                let input: Value = serde_json::from_str(r.json_body().unwrap()).unwrap();
                let mut members = s.members.borrow_mut();
                let rows = members.entry(parent).or_default();
                let mut status = s.status.borrow_mut();
                if rows.len() > batch * 256 {
                    let input = input["children"].as_array().unwrap();
                    let missing: Vec<_> = input
                        .iter()
                        .filter(|v| v["intent"] == "new")
                        .map(|v| &v["blobId"])
                        .collect();
                    return Ok((
                        200,
                        Reply::Json(json!({
                            "nextBatch": rows.len().div_ceil(256),
                            "missingIds": missing,
                            "replay": true
                        })),
                    ));
                }
                let mut missing = vec![];
                for child in input["children"].as_array().unwrap() {
                    let id: Id = child["blobId"].as_str().unwrap().parse().unwrap();
                    if child["intent"] == "new" {
                        status["missingCount"] =
                            json!(status["missingCount"].as_u64().unwrap() + 1);
                    }
                    if !s.objects.borrow().contains_key(&id) {
                        missing.push(id);
                    }
                    rows.push(child.clone());
                }
                if status["root"]["blobId"] == parts[6] {
                    status["declaredMembers"] = json!(rows.len());
                }
                Ok((
                    200,
                    Reply::Json(json!({"nextBatch": batch + 1, "missingIds": missing})),
                ))
            }
            ("PUT", "transfers", Some("objects")) => {
                let object_id: Id = parts[6].parse().unwrap();
                let bytes = body.unwrap().clone();
                let kind = h["x-synch-object-kind"].clone();
                let is_block = kind == "block";
                let _put_guard =
                    is_block.then(|| enter_flight(&s.in_flight_puts, &s.peak_in_flight_puts));
                // Verify cursor contains this object in `in_flight` (or `last`).
                let cursor_raw = self.0.tables.uploads.borrow()
                    [&(super::id(2).to_string(), parts[4].into(), "cursor".into())]
                    .clone();
                let cursor: Value = serde_json::from_str(&cursor_raw).unwrap();
                let recorded = cursor["in_flight"]
                    .as_array()
                    .is_some_and(|arr| arr.iter().any(|entry| entry["id"] == parts[6]))
                    || cursor["last"]["id"] == parts[6];
                assert!(
                    recorded,
                    "PUT issued for object not recorded in cursor: {cursor}"
                );

                s.seen_bodies
                    .borrow_mut()
                    .entry(object_id)
                    .or_default()
                    .push(bytes.clone());

                let attempt = if is_block {
                    let n = s.put_attempts.get() + 1;
                    s.put_attempts.set(n);
                    n
                } else {
                    0
                };
                s.clock.sleep(s.rtt_ms.get()).await;
                if is_block && s.fail_put_at.get() == attempt {
                    return Err("injected put error".into());
                }
                let mut status = s.status.borrow_mut();
                if kind == "manifest" {
                    assert_eq!(status["missingCount"], 1);
                    status["root"]["state"] = json!("live");
                }
                if s.objects.borrow_mut().insert(object_id, bytes).is_none() {
                    status["missingCount"] = json!(status["missingCount"].as_u64().unwrap() - 1);
                }
                let mut response = status.clone();
                response["objectState"] = json!("live");
                Ok((200, Reply::Json(response)))
            }
            ("POST", "transfers", Some("seal")) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                let mut status = s.status.borrow_mut();
                assert_eq!(status["missingCount"], 0);
                status["phase"] = json!("sealed");
                Ok((200, Reply::Json(status.clone())))
            }
            ("GET", "transfers", None) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                if let Some(e) = s.status_error.get() {
                    return Err(e.into());
                }
                let status = s.status.borrow();
                let mut response = status.clone();
                response["parentId"] = r.path().split_once("?parentId=").map_or_else(
                    || status["root"]["blobId"].clone(),
                    |(_, parent)| json!(parent),
                );
                let parent: Id = response["parentId"].as_str().unwrap().parse().unwrap();
                let mut children = s.members.borrow().get(&parent).cloned().unwrap_or_default();
                for child in &mut children {
                    let cid: Id = child["blobId"].as_str().unwrap().parse().unwrap();
                    child["state"] = json!(if s.objects.borrow().contains_key(&cid) {
                        "live"
                    } else {
                        "missing"
                    });
                }
                response["children"] = json!(children);
                Ok((200, Reply::Json(response)))
            }
            ("DELETE", "transfers", None) => {
                s.clock.sleep(s.rtt_ms.get()).await;
                s.cancelled.set(true);
                Ok((204, Reply::Empty))
            }
            _ => panic!("unexpected {} {}", r.method(), path),
        }
    }
}

fn fixed_budget(
    profile: ResourceProfile,
    caps: ResourceLimits,
    blocks_target: Option<u64>,
) -> ByteBudget<Vec<u8>, String> {
    let budget = ByteBudget::adaptive(
        profile,
        None,
        caps,
        ResourceLimits::default(),
        str::to_owned,
    )
    .unwrap();
    if let Some(blocks) = blocks_target {
        let mut targets = budget.scheduling_targets().unwrap();
        targets.blocks = blocks;
        budget.set_scheduling_targets(targets).unwrap();
    }
    budget.enable_metrics();
    budget
}

#[test]
fn desktop_and_mobile_concurrency_windows_and_regression_guard() {
    let file = Rc::new(SyntheticFile::new(6, MIN_BLOCK));
    for (profile, blocks_target, expected_w) in [
        (ResourceProfile::Cli, Some(2), 2),
        (ResourceProfile::ObsidianDesktop, Some(3), 3),
        (ResourceProfile::ObsidianMobile, None, 1),
    ] {
        let server = Rc::<PipeServer>::default();
        server.rtt_ms.set(100);

        let upload_budget = fixed_budget(profile, ResourceLimits::default(), blocks_target);
        let uploader = PipeClient::new(&server, &file, upload_budget.clone(), 16 << 20);
        let res = server
            .clock
            .run(uploader.blocks().push(id(2), PATH, 0, file.file));
        assert_eq!(res, Ok(33));
        assert_eq!(
            server.peak_in_flight_puts.get(),
            expected_w,
            "upload peak concurrency mismatch for {profile:?} (blocks={blocks_target:?})"
        );
        // Regression guard: desktop/CLI with http_requests >= 3 must exceed 1.
        if expected_w > 1 {
            assert!(
                server.peak_in_flight_puts.get() > 1,
                "Transfer::records reverted to serial execution"
            );
        }
        assert!(upload_budget.is_idle());

        server.reset_peaks();
        let download_budget = fixed_budget(profile, ResourceLimits::default(), blocks_target);
        let downloader = PipeClient::new(&server, &file, download_budget.clone(), 16 << 20);
        let remote = server.remote();
        server
            .clock
            .run(downloader.blocks().install(&remote))
            .unwrap();
        assert_eq!(
            server.peak_in_flight_gets.get(),
            expected_w,
            "download peak concurrency mismatch for {profile:?} (blocks={blocks_target:?})"
        );
        if expected_w > 1 {
            assert!(
                server.peak_in_flight_gets.get() > 1,
                "Lease::records reverted to serial execution"
            );
        }
        assert_eq!(
            *downloader.0.downloaded_digest.borrow(),
            Some(file.file.sha256)
        );
        assert!(download_budget.is_idle());
    }
}

#[test]
fn dynamic_fallback_to_window_one_when_budget_lacks_extra_headroom() {
    let file = Rc::new(SyntheticFile::new(4, MIN_BLOCK));
    let server = Rc::<PipeServer>::default();
    server.rtt_ms.set(50);

    // Give just enough bulk bytes for the main reservation + 512 KiB (< 1 MiB block),
    // so the main manifest fits but no extra in-flight block buffer can be granted.
    let protected = 8 << 20;
    let upload_required = manifest::Reader::Ranges
        .reservation(file.file.length, true)
        .unwrap();
    let tight_upload_caps = ResourceLimits {
        bytes: upload_required + protected + 512 * 1024,
        protected_bytes: protected,
        ..Default::default()
    };

    let upload_budget = fixed_budget(ResourceProfile::Cli, tight_upload_caps, Some(3));
    let uploader = PipeClient::new(&server, &file, upload_budget.clone(), 0);
    assert_eq!(
        server
            .clock
            .run(uploader.blocks().push(id(2), PATH, 0, file.file)),
        Ok(33)
    );
    assert_eq!(server.peak_in_flight_puts.get(), 1);
    assert!(upload_budget.is_idle());

    server.reset_peaks();
    let tight_download_caps = ResourceLimits {
        bytes: SLOT + protected + 512 * 1024,
        protected_bytes: protected,
        ..Default::default()
    };
    let download_budget = fixed_budget(ResourceProfile::Cli, tight_download_caps, Some(3));
    let downloader = PipeClient::new(&server, &file, download_budget.clone(), 0);
    let remote = server.remote();
    server
        .clock
        .run(downloader.blocks().install(&remote))
        .unwrap();
    assert_eq!(server.peak_in_flight_gets.get(), 1);
    assert_eq!(
        *downloader.0.downloaded_digest.borrow(),
        Some(file.file.sha256)
    );
    assert!(download_budget.is_idle());
}

#[test]
fn concurrent_gets_share_single_flight_lease_renewal() {
    let file = Rc::new(SyntheticFile::new(6, MIN_BLOCK));
    let server = Rc::<PipeServer>::default();
    server.rtt_ms.set(50);

    let upload_budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
    let uploader = PipeClient::new(&server, &file, upload_budget.clone(), 16 << 20);
    server
        .clock
        .run(uploader.blocks().push(id(2), PATH, 0, file.file))
        .unwrap();

    // Jump clock past LEASE_MS / 2 (450_000 ms) during the 1st block GET so the
    // next wave of 3 concurrent GETs all see an expired half-life simultaneously.
    server.jump_clock_on_get.set(Some((1, 500_000)));
    let download_budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
    let downloader = PipeClient::new(&server, &file, download_budget.clone(), 16 << 20);
    let remote = server.remote();
    server
        .clock
        .run(downloader.blocks().install(&remote))
        .unwrap();
    assert_eq!(
        server.renewals.get(),
        1,
        "expected exactly one shared renewal"
    );
    assert_eq!(
        *downloader.0.downloaded_digest.borrow(),
        Some(file.file.sha256)
    );
    assert!(download_budget.is_idle());
}

#[test]
fn multi_in_flight_upload_recovery_retry_eviction_and_missing_count_check() {
    let file = Rc::new(SyntheticFile::new(6, MIN_BLOCK));

    // Subcase 1: Interrupt with 3 blocks in flight -> reject missingCount mismatch ->
    // resume cleanly retrying exact cached ciphertexts (no nonce regeneration).
    for evict_one in [false, true] {
        let server = Rc::<PipeServer>::default();
        server.rtt_ms.set(100);
        // Fail the 2nd block PUT while blocks 1, 2, 3 are all in flight.
        // Also fail the inline status check so the upload aborts immediately
        // leaving all 3 blocks in `Journal.in_flight` and their ciphertexts in `RetryCache`.
        server.fail_put_at.set(2);
        server.status_error.set(Some("disconnected"));

        let budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
        let client = PipeClient::new(&server, &file, budget.clone(), 16 << 20);
        let err = server
            .clock
            .run(client.blocks().push(id(2), PATH, 0, file.file))
            .unwrap_err();
        assert_eq!(err, "disconnected");
        assert!(budget.usage().reserved == 0.);

        // Verify multiple entries were durably recorded in cursor.in_flight.
        let pending = client.0.tables.get(&id(2).to_string()).unwrap().state();
        let mutation_id = pending.dirty.as_ref().unwrap().mutation_id.clone();
        let cursor_raw = client.0.tables.uploads.borrow()
            [&(id(2).to_string(), mutation_id.clone(), "cursor".into())]
            .clone();
        let cursor: Value = serde_json::from_str(&cursor_raw).unwrap();
        let in_flight = cursor["in_flight"].as_array().unwrap();
        assert!(
            in_flight.len() >= 2,
            "expected multiple in-flight entries in journal cursor, got {cursor}"
        );

        server.fail_put_at.set(0);
        server.status_error.set(None);

        // Tampering with missingCount must be rejected.
        let saved_missing = server.status.borrow()["missingCount"].clone();
        server.status.borrow_mut()["missingCount"] = json!(99);
        let mismatch = server
            .clock
            .run(client.blocks().push(id(2), PATH, 0, file.file))
            .unwrap_err();
        assert_eq!(mismatch, "Manifest progress disagrees with journal");
        server.status.borrow_mut()["missingCount"] = saved_missing;

        if evict_one {
            // Evict one unconfirmed ciphertext from RetryCache -> must cancel safely
            // and restart with a fresh transfer ID.
            let unconfirmed_id = in_flight
                .iter()
                .map(|e| e["id"].as_str().unwrap())
                .find(|bid| !server.objects.borrow().contains_key(&bid.parse().unwrap()))
                .unwrap();
            client.cache().unwrap().forget(unconfirmed_id);
        }

        let res = server
            .clock
            .run(client.blocks().push(id(2), PATH, 0, file.file));
        assert_eq!(res, Ok(33));
        assert_eq!(server.cancelled.get(), evict_one);
        if !evict_one {
            // Every retried block must have sent the EXACT same ciphertext bytes!
            for (bid, bodies) in server.seen_bodies.borrow().iter() {
                if bodies.len() > 1 {
                    for body in &bodies[1..] {
                        assert_eq!(
                            &bodies[0], body,
                            "ciphertext regenerated for retried block {bid}"
                        );
                    }
                }
            }
            assert_eq!(server.commit.borrow()["mutationId"], mutation_id);
        } else {
            assert_ne!(server.commit.borrow()["mutationId"], mutation_id);
        }
        assert!(budget.is_idle());
    }

    // Subcase 2: Legacy cursor (only `last`, no `in_flight` field) still resumes cleanly.
    let server = Rc::<PipeServer>::default();
    server.rtt_ms.set(50);
    server.fail_put_at.set(1);
    server.status_error.set(Some("disconnected"));
    let budget = fixed_budget(
        ResourceProfile::ObsidianMobile,
        ResourceLimits::default(),
        None,
    );
    let client = PipeClient::new(&server, &file, budget.clone(), 16 << 20);
    assert!(
        server
            .clock
            .run(client.blocks().push(id(2), PATH, 0, file.file))
            .is_err()
    );
    let pending = client.0.tables.get(&id(2).to_string()).unwrap().state();
    let mutation_id = pending.dirty.as_ref().unwrap().mutation_id.clone();
    {
        let mut uploads = client.0.tables.uploads.borrow_mut();
        let entry = uploads
            .get_mut(&(id(2).to_string(), mutation_id.clone(), "cursor".into()))
            .unwrap();
        let mut val: Value = serde_json::from_str(entry).unwrap();
        val.as_object_mut().unwrap().remove("in_flight");
        *entry = val.to_string();
    }
    server.fail_put_at.set(0);
    server.status_error.set(None);
    assert_eq!(
        server
            .clock
            .run(client.blocks().push(id(2), PATH, 0, file.file)),
        Ok(33)
    );
    assert!(!server.cancelled.get());
    assert_eq!(server.commit.borrow()["mutationId"], mutation_id);
    assert!(budget.is_idle());
}

#[test]
fn failing_block_get_or_put_cancels_in_flight_without_leaking_permits_or_holds() {
    let file = Rc::new(SyntheticFile::new(6, MIN_BLOCK));
    let server = Rc::<PipeServer>::default();
    server.rtt_ms.set(100);

    // 1. Failing block PUT aborts remaining in-flight PUTs without leaking permits or holds.
    server.fail_put_at.set(2);
    server.status_error.set(Some("put_status_failed"));
    let upload_budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
    let uploader = PipeClient::new(&server, &file, upload_budget.clone(), 0);
    let err = server
        .clock
        .run(uploader.blocks().push(id(2), PATH, 0, file.file))
        .unwrap_err();
    assert_eq!(err, "put_status_failed");
    assert_eq!(server.in_flight_puts.get(), 0);
    assert_eq!(server.in_flight_http.get(), 0);
    assert!(
        upload_budget.is_idle(),
        "leaked permits or holds after failed PUT"
    );

    // Complete upload cleanly so we can test failing block GET.
    server.fail_put_at.set(0);
    server.status_error.set(None);
    let clean_server = Rc::<PipeServer>::default();
    clean_server.rtt_ms.set(100);
    let clean_budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
    let clean_uploader = PipeClient::new(&clean_server, &file, clean_budget.clone(), 16 << 20);
    clean_server
        .clock
        .run(clean_uploader.blocks().push(id(2), PATH, 0, file.file))
        .unwrap();
    assert!(clean_budget.is_idle());

    // 2. Failing block GET aborts remaining in-flight GETs without leaking permits or holds.
    clean_server.fail_get_at.set(2);
    let download_budget = fixed_budget(ResourceProfile::Cli, ResourceLimits::default(), Some(3));
    let downloader = PipeClient::new(&clean_server, &file, download_budget.clone(), 16 << 20);
    let remote = clean_server.remote();
    let err = clean_server
        .clock
        .run(downloader.blocks().install(&remote))
        .unwrap_err();
    assert_eq!(err, "injected get error");
    assert_eq!(clean_server.in_flight_gets.get(), 0);
    assert_eq!(clean_server.in_flight_http.get(), 0);
    assert!(
        download_budget.is_idle(),
        "leaked permits or holds after failed GET"
    );
}

#[test]
fn benchmark_50_block_manifest_pipelining_rtt() {
    // 50 blocks x 4 MiB = 200 MiB manifest.
    let file = Rc::new(SyntheticFile::new(50, TARGET_BLOCK));
    let mut results = Vec::new();

    for rtt_ms in [0u64, 100, 300] {
        let mut baseline_up = 0u64;
        let mut baseline_down = 0u64;

        for window in [1u64, 2, 3] {
            let server = Rc::<PipeServer>::default();
            server.rtt_ms.set(rtt_ms);

            // Upload benchmark
            let up_budget = fixed_budget(
                ResourceProfile::Cli,
                ResourceLimits::default(),
                Some(window),
            );
            let uploader = PipeClient::new(&server, &file, up_budget.clone(), 0);
            let up_start = server.clock.now();
            assert_eq!(
                server
                    .clock
                    .run(uploader.blocks().push(id(2), PATH, 0, file.file)),
                Ok(33)
            );
            let up_ms = server.clock.now() - up_start;
            let up_peak_http = server.peak_in_flight_puts.get();
            let up_peak_bytes = up_budget.metrics().unwrap().peak_charged as u64;
            assert_eq!(up_peak_http, window as usize);
            assert!(up_peak_bytes <= 136 * 1024 * 1024);
            assert!(up_budget.is_idle());

            // Download benchmark
            server.reset_peaks();
            let down_budget = fixed_budget(
                ResourceProfile::Cli,
                ResourceLimits::default(),
                Some(window),
            );
            let downloader = PipeClient::new(&server, &file, down_budget.clone(), 0);
            let remote = server.remote();
            let down_start = server.clock.now();
            server
                .clock
                .run(downloader.blocks().install(&remote))
                .unwrap();
            let down_ms = server.clock.now() - down_start;
            let down_peak_http = server.peak_in_flight_gets.get();
            let down_peak_bytes = down_budget.metrics().unwrap().peak_charged as u64;
            assert_eq!(down_peak_http, window as usize);
            assert!(down_peak_bytes <= 136 * 1024 * 1024);
            assert_eq!(
                *downloader.0.downloaded_digest.borrow(),
                Some(file.file.sha256)
            );
            assert!(down_budget.is_idle());

            if window == 1 {
                baseline_up = up_ms;
                baseline_down = down_ms;
            } else if window == 3 && rtt_ms >= 100 {
                let up_reduction = 1.0 - (up_ms as f64 / baseline_up as f64);
                let down_reduction = 1.0 - (down_ms as f64 / baseline_down as f64);
                assert!(
                    up_reduction >= 0.50,
                    "upload W=3 latency reduction {:.1}% < 50% at {rtt_ms}ms RTT (base={baseline_up}ms, w3={up_ms}ms)",
                    up_reduction * 100.0
                );
                assert!(
                    down_reduction >= 0.50,
                    "download W=3 latency reduction {:.1}% < 50% at {rtt_ms}ms RTT (base={baseline_down}ms, w3={down_ms}ms)",
                    down_reduction * 100.0
                );
            }

            results.push((
                rtt_ms,
                window,
                up_ms,
                up_peak_http,
                up_peak_bytes,
                down_ms,
                down_peak_http,
                down_peak_bytes,
            ));
        }
    }

    let mut unique_rtts = BTreeSet::new();
    println!("\n=== 50-block (200 MiB) Manifest Pipelining Benchmark ===");
    println!(
        "| RTT (ms) | W | Upload (ms) | Up Peak HTTP | Up Peak MiB | Download (ms) | Down Peak HTTP | Down Peak MiB |"
    );
    println!("|---:|---:|---:|---:|---:|---:|---:|---:|");
    for (rtt, w, up_ms, up_http, up_bytes, down_ms, down_http, down_bytes) in results {
        unique_rtts.insert(rtt);
        println!(
            "| {rtt} | {w} | {up_ms} | {up_http} | {:.1} | {down_ms} | {down_http} | {:.1} |",
            up_bytes as f64 / (1024.0 * 1024.0),
            down_bytes as f64 / (1024.0 * 1024.0),
        );
    }
    assert_eq!(unique_rtts.len(), 3);
}
