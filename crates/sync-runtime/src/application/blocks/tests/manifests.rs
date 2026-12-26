use super::*;
mod journal;
mod planning;
use manifest::Source;
use std::collections::BTreeMap;
use sync_content::v3::{
    MAX_BLOCK, MIN_BLOCK, Manifest, Members, Page,
    plan::{self, Origin},
};

#[derive(Default)]
pub(super) struct Storage {
    pub(super) range_reads: Cell<usize>,
    pub(super) fail_range_at: Cell<usize>,
    objects: RefCell<BTreeMap<Id, Vec<u8>>>,
    members: RefCell<BTreeMap<Id, Vec<Value>>>,
    pub(super) writes: RefCell<Vec<String>>,
    lost: RefCell<Option<Vec<u8>>>,
    lose_seal: Cell<bool>,
    scratch_error: Cell<Option<planning::Fault>>,
    interrupt: Cell<bool>,
    pub(super) lose_declaration: Cell<bool>,
    busy: Cell<bool>,
    pub(super) lease: RefCell<Option<String>>,
    pub(super) renewals: Cell<usize>,
    read_delay: Cell<u64>,
    pub(super) appends: Cell<usize>,
    append_delay: Cell<u64>,
    stall_append_at: Cell<usize>,
    expires: Cell<u64>,
    invalid_seal: Cell<bool>,
    pub(super) requests: RefCell<Vec<Id>>,
    reads: RefCell<Vec<String>>,
    pub(super) fail_at: Cell<usize>,
    wrong_cursor: Cell<bool>,
    pub(super) counting: Cell<bool>,
    pub(super) lose_sink: Cell<bool>,
    edit_at: Cell<usize>,
    cancel_at: Cell<usize>,
}

impl Storage {
    pub(super) fn object(&self, id: &str) -> Option<Vec<u8>> {
        self.objects
            .borrow()
            .get(&id.parse::<Id>().unwrap())
            .cloned()
    }
    pub(super) fn execute(
        &self,
        c: &Client,
        r: &http::Request,
        body: Option<&Vec<u8>>,
    ) -> Result<(u16, Reply<Vec<u8>>), String> {
        let s = &c.0.server;
        let path = r.path().split('?').next().unwrap();
        let parts: Vec<_> = path.split('/').collect();
        let h = r.headers();
        let mut status = s.status.borrow_mut();
        let value = match (r.method(), parts[3], parts.get(5).copied()) {
            ("PUT", "roots", Some("reads")) => {
                if self.lease.borrow().is_none() {
                    self.reads.borrow_mut().push(path.to_owned());
                }
                if let Some(active) = self.lease.replace(Some(path.to_owned())) {
                    assert_eq!(active, path);
                    assert!(c.0.now.get() < self.expires.get());
                    self.renewals.set(self.renewals.get() + 1);
                }
                self.expires.set(c.0.now.get() + 900_000);
                json!({})
            }
            ("DELETE", "roots", Some("reads")) => {
                assert_eq!(self.lease.take().as_deref(), Some(path));
                return Ok((204, Reply::Empty));
            }
            ("GET", "roots", Some("members")) => {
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
                assert_eq!(
                    self.lease.borrow().as_ref().unwrap(),
                    &format!("/v1/sync/roots/{root}/reads/{}", params["readId"])
                );
                let batch = params.get("after").map_or(0, |v| {
                    v.rsplit('.').next().unwrap().parse::<usize>().unwrap() + 1
                });
                let rows = self.members.borrow();
                let records = &rows[&parent];
                let children=records.iter().skip(batch*256).take(256)
                    .map(|v|json!({"blobId":v["blobId"],"kind":v["kind"],"sizeBytes":v["sizeBytes"]}))
                    .collect::<Vec<_>>();
                let after = if self.wrong_cursor.get()
                    && (records.len() > 256 || !self.counting.get())
                {
                    Some(format!("{root}.{}.{batch}", id(999)))
                } else {
                    (records.len() > (batch + 1) * 256).then(|| format!("{root}.{parent}.{batch}"))
                };
                json!({"parentId":parent,"children":children,"after":after})
            }
            ("GET", "roots", Some("objects")) => {
                let active = self.lease.borrow();
                let read = active.as_ref().unwrap().rsplit('/').next().unwrap();
                assert!(r.path().contains(&format!("?readId={read}")));
                let object = parts[6].parse::<Id>().unwrap();
                if object == id(201) {
                    assert!(r.path().ends_with(&format!("&pageId={}", id_for_page())))
                }
                self.requests.borrow_mut().push(object);
                if self.lose_sink.take() {
                    c.0.writes.update(|w| manifest::Writes {
                        manifest: None,
                        ..w
                    });
                }
                if self.fail_at.get() == self.requests.borrow().len() {
                    return Err("interrupted".into());
                }
                if self.cancel_at.get() == self.requests.borrow().len() {
                    c.budget().cancel("cancelled".into());
                }
                if self.edit_at.get() == self.requests.borrow().len() {
                    c.write(b"concurrent edit");
                }
                c.0.now.set(c.0.now.get() + self.read_delay.get());
                if c.0.now.get() >= self.expires.get() {
                    return Err("read_expired".into());
                }
                return Ok((
                    200,
                    Reply::Ciphertext(
                        self.objects.borrow()[&parts[6].parse::<Id>().unwrap()].clone(),
                    ),
                ));
            }
            ("PUT", "transfers", None) => {
                assert!(body.is_none());
                assert_eq!(parts[4], c.state().dirty.unwrap().mutation_id);
                assert_eq!(parts[4], h["x-synch-mutation-id"]);
                let parts_on_disk = c.0.tables.uploads.borrow();
                for key in ["root", "cursor"] {
                    assert!(parts_on_disk.contains_key(&(
                        id(2).to_string(),
                        parts[4].into(),
                        key.into()
                    )));
                }
                self.members.borrow_mut().clear();
                *status = json!({"transferId":parts[4],"phase":"open","declaredMembers":0,"missingCount":1,
                    "expectedMembers":h["x-synch-expected-members"].parse::<usize>().unwrap(),
                    "root":{"blobId":h["x-synch-root-id"],"kind":"manifest","state":"missing",
                        "sizeBytes":h["x-synch-cipher-bytes"].parse::<usize>().unwrap()}});
                status.clone()
            }
            ("PUT", "transfers", Some("members")) => {
                let parent: Id = parts[6].parse().unwrap();
                let batch: usize = parts[7].parse().unwrap();
                let input: Value = serde_json::from_str(r.json_body().unwrap()).unwrap();
                let mut members = self.members.borrow_mut();
                let rows = members.entry(parent).or_default();
                if rows.len() > batch * 256 {
                    let input = input["children"].as_array().unwrap();
                    assert_eq!(&rows[batch * 256..batch * 256 + input.len()], input);
                    let missing: Vec<_> = input
                        .iter()
                        .filter(|v| v["intent"] == "new")
                        .map(|v| &v["blobId"])
                        .collect();
                    return Ok((
                        200,
                        Reply::Json(
                            json!({"nextBatch":rows.len().div_ceil(256),"missingIds":missing,"replay":true}),
                        ),
                    ));
                }
                assert_eq!(rows.len(), batch * 256);
                let mut missing = vec![];
                for child in input["children"].as_array().unwrap() {
                    let id: Id = child["blobId"].as_str().unwrap().parse().unwrap();
                    if child["intent"] == "new" {
                        status["missingCount"] =
                            json!(status["missingCount"].as_u64().unwrap() + 1);
                    }
                    if !self.objects.borrow().contains_key(&id) {
                        missing.push(id)
                    }
                    rows.push(child.clone());
                }
                if status["root"]["blobId"] == parts[6] {
                    status["declaredMembers"] = json!(rows.len());
                }
                if self.lose_declaration.take() {
                    return Err("lost declaration".into());
                }
                json!({"nextBatch":batch+1,"missingIds":missing})
            }
            ("PUT", "transfers", Some("objects")) => {
                let id: Id = parts[6].parse().unwrap();
                let bytes = body.unwrap();
                let cursor = &c.0.tables.uploads.borrow()
                    [&(super::id(2).to_string(), parts[4].into(), "cursor".into())];
                let sent: Value = serde_json::from_str(cursor).unwrap();
                assert_eq!(sent["last"]["id"], parts[6]);
                assert_eq!(
                    h["x-synch-cipher-sha256"],
                    digest(&FileDigest::of(bytes).sha256)
                );
                let kind = &h["x-synch-object-kind"];
                if kind == "block" && self.members.borrow().len() > 1 {
                    assert!(r.path().ends_with(&format!("?pageId={}", id_for_page())));
                }
                if self.interrupt.take() {
                    return Err("disconnected".into());
                }
                if s.lose_put.take() {
                    self.lost.replace(Some(bytes.clone()));
                    return Err("lost".into());
                }
                if let Some(original) = self.lost.take() {
                    assert_eq!(original, *bytes)
                }
                if kind == "manifest" {
                    assert_eq!(status["missingCount"], 1);
                    assert_eq!(status["root"]["sizeBytes"], bytes.len());
                    status["root"]["state"] = json!("live");
                }
                if s.edit_on_put.take() {
                    c.write(b"newer")
                }
                assert!(
                    self.objects
                        .borrow_mut()
                        .insert(id, bytes.clone())
                        .is_none()
                );
                self.writes.borrow_mut().push(kind.clone());
                status["missingCount"] = json!(status["missingCount"].as_u64().unwrap() - 1);
                let mut response = status.clone();
                response["objectState"] = json!("live");
                response
            }
            ("POST", "transfers", Some("seal")) => {
                assert_eq!(status["missingCount"], 0);
                if !self.invalid_seal.get() {
                    status["phase"] = json!("sealed");
                }
                if self.lose_seal.take() {
                    return Err("lost seal".into());
                }
                status.clone()
            }
            ("GET", "transfers", None) => {
                if let Some(e) = s.status_error.get() {
                    return Err(e.into());
                }
                let mut response = status.clone();
                response["parentId"] = r.path().split_once("?parentId=").map_or_else(
                    || status["root"]["blobId"].clone(),
                    |(_, parent)| json!(parent),
                );
                let parent = response["parentId"]
                    .as_str()
                    .unwrap()
                    .parse::<Id>()
                    .unwrap();
                let mut children = self
                    .members
                    .borrow()
                    .get(&parent)
                    .cloned()
                    .unwrap_or_default();
                for child in &mut children {
                    let id: Id = child["blobId"].as_str().unwrap().parse().unwrap();
                    child["state"] = json!(if self.objects.borrow().contains_key(&id) {
                        "live"
                    } else if self.busy.get() {
                        "writing"
                    } else {
                        "missing"
                    });
                }
                response["children"] = json!(children);
                response
            }
            ("DELETE", "transfers", None) => {
                s.cancelled.set(true);
                return Ok((204, Reply::Empty));
            }
            _ => panic!("unexpected {} {}", r.method(), path),
        };
        Ok((200, Reply::Json(value)))
    }
}

pub(super) fn sample() -> Vec<u8> {
    let mut x = 0x13579bdfu32;
    (0..4_764_300)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x >> 24) as u8
        })
        .collect()
}

#[test]
fn verified_manifest_roundtrip_and_previous_block_reuse() {
    let s = Rc::default();
    let a = Client::new(&s);
    let mut bytes = sample();
    s.lose_put.set(true);
    assert_eq!(a.push(0, &bytes), Ok(33));
    assert_eq!(*s.manifest.writes.borrow(), ["block", "block", "manifest"]);
    let state = a.state();
    assert!(state.dirty.is_none());
    let Some(ContentRef::Manifest(root)) = state.base.v3.unwrap().content_ref else {
        panic!()
    };
    let cipher = a.cipher().v3(id(1), KeyVersion::MIN);
    {
        let objects = s.manifest.objects.borrow();
        let opened =
            block_on(cipher.open_manifest(root, FileDigest::of(&bytes), &objects[&root])).unwrap();
        let Members::Blocks(records) = opened.manifest().members() else {
            panic!()
        };
        let mut plain = vec![];
        for b in records {
            plain.extend(block_on(cipher.open_block(*b, &objects[&b.id])).unwrap());
        }
        assert_eq!(plain, bytes);
    }
    s.manifest.writes.borrow_mut().clear();
    *bytes.last_mut().unwrap() ^= 1;
    assert_eq!(a.push(1, &bytes), Ok(33));
    assert_eq!(*s.manifest.writes.borrow(), ["block", "manifest"]);
    assert!(s.manifest.lease.borrow().is_none());
    assert_eq!(a.budget().usage().reserved, 0.);
}

#[test]
fn lost_seal_replays_the_journal_without_resending_bytes() {
    let s = Rc::default();
    let a = Client::new(&s);
    let bytes = sample();
    s.manifest.lose_seal.set(true);
    assert!(a.push(0, &bytes).is_err());
    let pending = a.state().dirty.unwrap();
    let restarted = Client::new(&s);
    a.0.tables.reopen_into(&restarted.0.tables);
    assert_eq!(restarted.push(0, &bytes), Ok(33));
    assert_eq!(s.commit.borrow()["mutationId"], pending.mutation_id);
    assert_eq!(
        s.commit.borrow()["encryptedMetadata"],
        pending.encrypted_metadata
    );
    assert_eq!(s.manifest.writes.borrow().len(), 3);
}

#[test]
fn changed_source_or_unsealed_transfer_cannot_publish() {
    let bytes = sample();
    for changed in [true, false] {
        let s = Rc::default();
        let a = Client::new(&s);
        s.edit_on_put.set(changed);
        s.manifest.invalid_seal.set(!changed);
        assert!(a.push(0, &bytes).is_err());
        assert_eq!(s.cancelled.get(), changed);
        assert!(s.commit.borrow().is_null());
        assert_eq!(a.budget().usage().reserved, 0.);
        if changed {
            assert_eq!(a.writer().files.borrow()[PATH], b"newer");
            assert!(a.state().editable_v3(crate::VAULT_KEY_VERSION));
        }
    }
}

#[test]
fn unsupported_sources_never_reserve_a_manifest() {
    let s = Rc::default();
    let a = Client::new(&s);

    a.0.upload_limit.set(MAX_BLOCK as u64);
    let expected = FileDigest {
        length: MAX_BLOCK as u64 + 1,
        sha256: [0; 32],
    };
    assert!(block_on(a.blocks().push(id(2), PATH, 0, expected)).is_err());
    assert!(s.status.borrow().is_null());
    assert_eq!(a.0.snapshot_reads.get(), 0);
}

#[test]
fn buffered_planning_and_transfer_share_a_single_source_for_both_root_kinds() {
    for bytes in [vec![], b"direct".to_vec(), sample(), vec![0; MAX_BLOCK + 1]] {
        let s = Rc::default();
        let a = Client::new(&s);
        a.0.upload_limit.set(bytes.len() as u64);
        assert_eq!(a.push(0, &bytes), Ok(33));
        // One source read, then fresh verification before and after commit.
        assert_eq!(a.0.snapshot_reads.get(), 3);
        assert_eq!(a.budget().usage().reserved, 0.);
        let manifest = !s.manifest.writes.borrow().is_empty();
        assert_eq!(manifest, bytes.len() > MIN_BLOCK);
    }
}

#[test]
fn switching_from_manifest_to_a_verified_block_sends_no_new_ciphertext() {
    let s = Rc::default();
    let a = Client::new(&s);
    let bytes = sample();
    assert_eq!(a.push(0, &bytes), Ok(33));
    let root = *s.remote().content_ref.root_id();
    let cipher = a.cipher().v3(id(1), KeyVersion::MIN);
    let opened = block_on(cipher.open_manifest(
        root,
        FileDigest::of(&bytes),
        &s.manifest.objects.borrow()[&root],
    ))
    .unwrap();
    let Members::Blocks(blocks) = opened.manifest().members() else {
        panic!()
    };
    let first = blocks[0];
    let data = &bytes[..first.length as usize];
    assert_eq!(a.push(1, data), Ok(33));
    assert_eq!(s.remote().content_ref, ContentRef::Block(first.id));
    assert_eq!(s.puts.get(), 0);
    assert_eq!(a.push(2, data), Ok(33));
    assert_eq!(s.puts.get(), 0);
    let peer = Client::new(&s);
    block_on(peer.blocks().install(&s.remote())).unwrap();
    assert_eq!(peer.writer().files.borrow()[PATH], data);
}

#[test]
fn snapshot_ranges_and_live_checks_are_independent() {
    let s = Rc::default();
    let a = Client::new(&s);
    a.write(b"abcd");
    let grant = block_on(a.budget().request_bulk(4)).unwrap();
    let mut source = block_on(manifest::Buffered::open(
        a.clone(),
        &grant,
        PATH,
        FileDigest::of(b"abcd"),
    ))
    .unwrap();
    a.write(b"abce");
    assert_eq!(block_on(source.read(1, 3)).unwrap(), b"bcd");
    assert!(block_on(source.read(u64::MAX, 1)).is_err());
    assert!(block_on(source.read(3, 2)).is_err());
    source.release_bytes();
    assert!(block_on(source.read(0, 1)).is_err());
    assert!(block_on(source.check()).is_err());
    a.write(b"abcd");
    block_on(source.check()).unwrap();
}

// Exercise the paged wire format without retaining a large test file.
const COUNT: usize = 257;
fn id_for_page() -> Id {
    id(200)
}
pub(super) enum Snapshot {
    Inline(Box<manifest::Buffered<Client>>, Client),
    Repeated(Page, bool),
}
impl Snapshot {
    pub(super) async fn open(
        client: Client,
        grant: &Grant<Client>,
        path: &str,
        expected: FileDigest,
    ) -> Result<Self, String> {
        if expected.length == (COUNT * MIN_BLOCK) as u64 {
            let b = Block {
                id: id(201),
                length: MIN_BLOCK as u32,
                sha256: FileDigest::of(&vec![0; MIN_BLOCK]).sha256,
            };
            Ok(Self::Repeated(Page::new(vec![b; COUNT])?, false))
        } else {
            Ok(Self::Inline(
                Box::new(manifest::Buffered::open(client.clone(), grant, path, expected).await?),
                client,
            ))
        }
    }
}
impl Source for Snapshot {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn prepare_previous(&mut self, pages: usize) -> Result<bool, String> {
        match self {
            Self::Inline(s, _) => s.prepare_previous(pages).await,
            Self::Repeated(..) => Ok(true),
        }
    }
    async fn remember(&mut self, key: Id, page: Page) -> Result<bool, String> {
        match self {
            Self::Inline(s, _) => s.remember(key, page).await,
            Self::Repeated(expected, reused) => {
                assert_eq!(key, id_for_page());
                assert_eq!(&page, expected);
                *reused = true;
                Ok(true)
            }
        }
    }
    async fn plan(
        &mut self,
        scope: plan::Scope,
        previous: Option<plan::Previous<'_>>,
    ) -> Result<plan::Root, String> {
        match self {
            Self::Inline(s, _) => s.plan(scope, previous).await,
            Self::Repeated(_, true) => {
                let Some(plan::Previous::Manifest(_, manifest)) = previous else {
                    panic!()
                };
                Ok(plan::Root::Manifest {
                    id: id(203),
                    origins: vec![Origin::Verified],
                    manifest: manifest.clone(),
                })
            }
            Self::Repeated(p, false) => Ok(plan::Root::Manifest {
                id: id(202),
                origins: vec![Origin::Fresh],
                manifest: Manifest::new(
                    scope.key_version,
                    repeated_digest(),
                    COUNT as u32,
                    Members::Pages(vec![p.descriptor(id_for_page(), 0, 0)]),
                )?,
            }),
        }
    }
    async fn page(&self, key: Id) -> Result<manifest::PagePlan, String> {
        assert_eq!(key, id_for_page());
        let Self::Repeated(page, reused) = self else {
            panic!()
        };
        let mut origins = vec![Origin::Verified; COUNT];
        let mut creates = std::collections::BTreeSet::new();
        if !*reused {
            origins.fill(Origin::Repeated);
            origins[0] = Origin::Fresh;
            creates.insert(id(201));
        }
        Ok(manifest::PagePlan {
            page: page.clone(),
            origins,
            creates,
        })
    }
    async fn read(&self, offset: u64, length: u32) -> Result<Vec<u8>, String> {
        match self {
            Self::Inline(s, client) => {
                let storage = &client.0.server.manifest;
                let n = storage.range_reads.get() + 1;
                storage.range_reads.set(n);
                if storage.fail_range_at.get() == n {
                    return Err("Range read failed".into());
                }
                s.read(offset, length).await
            }
            Self::Repeated(..) => Ok(vec![0; length as usize]),
        }
    }
    fn take_direct(&mut self) -> Option<Charged<Self::Bytes>> {
        match self {
            Self::Inline(s, client)
                if matches!(client.reader(), Some(manifest::Reader::Snapshot { .. })) =>
            {
                s.take_direct()
            }
            _ => None,
        }
    }
    fn immutable_snapshot(&self) -> bool {
        matches!(self, Self::Inline(s, client) if matches!(client.reader(), Some(manifest::Reader::Snapshot { .. })) && s.immutable_snapshot())
    }
    fn release_bytes(&mut self) {
        if let Self::Inline(s, _) = self {
            s.release_bytes();
        }
    }
    async fn check(&self) -> Result<(), String> {
        if let Self::Inline(s, _) = self {
            s.check().await?;
        }
        Ok(())
    }
}

fn repeated_digest() -> FileDigest {
    use sha2::{Digest, Sha256};
    let mut hash = Sha256::new();
    let block = vec![0; MIN_BLOCK];
    for _ in 0..COUNT {
        hash.update(&block)
    }
    FileDigest {
        length: (COUNT * MIN_BLOCK) as u64,
        sha256: hash.finalize().into(),
    }
}

#[test]
fn repeated_occurrences_send_one_block_then_page_then_root() {
    let s = Rc::default();
    let a = Client::new(&s);
    let file = repeated_digest();
    assert_eq!(block_on(a.blocks().push(id(2), PATH, 0, file)), Ok(33));
    assert_eq!(*s.manifest.writes.borrow(), ["block", "page", "manifest"]);
    let declarations = s.manifest.members.borrow();
    assert_eq!(declarations[&id(202)][0]["pageMembers"], 1);
    assert_eq!(declarations[&id_for_page()].len(), 1);
    let objects = s.manifest.objects.borrow();
    let cipher = a.cipher().v3(id(1), KeyVersion::MIN);
    let root = block_on(cipher.open_manifest(id(202), file, &objects[&id(202)])).unwrap();
    let page = block_on(cipher.open_page(&root, 0, &objects[&id_for_page()])).unwrap();
    assert_eq!(page.records().len(), COUNT);
}

#[test]
fn small_buffered_edit_can_reuse_a_block_from_a_paged_base() {
    let s = Rc::default();
    let a = Client::new(&s);
    assert_eq!(
        block_on(a.blocks().push(id(2), PATH, 0, repeated_digest())),
        Ok(33)
    );
    assert_eq!(a.push(1, &vec![0; MIN_BLOCK]), Ok(33));
    assert_eq!(s.remote().content_ref, ContentRef::Block(id(201)));
    assert_eq!(s.puts.get(), 0);
    assert!(s.manifest.lease.borrow().is_none());
}

#[test]
fn completed_objects_survive_a_failed_seal_and_lost_commit_ack() {
    let bytes = sample();
    let s = Rc::default();
    let a = Client::new(&s);
    s.manifest.invalid_seal.set(true);
    assert!(a.push(0, &bytes).is_err());
    s.manifest.invalid_seal.set(false);
    s.wrong_ack.set(true);
    assert!(a.push(0, &bytes).is_err());
    let original = s.commit.borrow().clone();
    assert!(!original.is_null());
    s.wrong_ack.set(false);
    s.status_error.set(Some("forbidden"));
    assert!(a.push(0, &bytes).is_err());
    s.status_error.set(Some("upload_closed"));
    assert_eq!(a.push(0, &bytes), Ok(33));
    assert_eq!(original, *s.commit.borrow());
    assert_eq!(s.manifest.writes.borrow().len(), 3);
}

#[test]
fn corrupt_previous_manifest_releases_lease_and_keeps_the_base() {
    let bytes = sample();
    let s = Rc::default();
    let a = Client::new(&s);
    assert_eq!(a.push(0, &bytes), Ok(33));
    let old = a.state();
    let root = *old.base.v3.as_ref().unwrap().content_ref.unwrap().root_id();
    s.manifest.objects.borrow_mut().get_mut(&root).unwrap()[20] ^= 1;
    assert!(a.push(1, &bytes).is_err());
    let interrupted = a.state();
    assert_eq!(interrupted.base, old.base);
    assert_eq!(interrupted.remote, old.remote);
    assert!(interrupted.editable_v3(crate::VAULT_KEY_VERSION));
    assert!(interrupted.dirty.unwrap().upload_attempt().is_some());
    assert!(s.manifest.lease.borrow().is_none());
    assert_eq!(s.manifest.writes.borrow().len(), 3);
}

#[test]
fn interrupted_open_upload_is_cancelled_before_replanning() {
    let s = Rc::default();
    let a = Client::new(&s);
    let bytes = sample();
    s.manifest.interrupt.set(true);
    s.status_error.set(Some("disconnected"));
    assert!(a.push(0, &bytes).is_err());
    let pending = a.state().dirty.unwrap();
    assert!(!s.cancelled.get());
    assert!(s.commit.borrow().is_null());
    s.status_error.set(None);
    assert_eq!(a.push(0, &bytes), Ok(33));
    assert!(s.cancelled.get());
    assert_ne!(s.commit.borrow()["mutationId"], pending.mutation_id);
    assert_ne!(
        s.commit.borrow()["contentRef"]["rootId"],
        pending
            .v3
            .unwrap()
            .content_ref
            .unwrap()
            .root_id()
            .to_string()
    );
}

#[test]
fn manifest_receipt_and_echo_queue_a_save_made_during_commit() {
    for lost in [false, true] {
        let s = Rc::default();
        let a = Client::new(&s);
        s.edit_on_commit.set(true);
        s.wrong_ack.set(lost);
        let bytes = sample();
        assert_eq!(a.push(0, &bytes).is_err(), lost);
        if lost {
            block_on(a.blocks().install(&s.remote())).unwrap();
        }
        let state = a.state();
        assert_eq!(state.base.revision, 1);
        assert_eq!(
            state.base.hash,
            Some(digest(&FileDigest::of(&bytes).sha256))
        );
        let pending = state.dirty.unwrap();
        assert!(pending.queued_block());
        assert_eq!(pending.base_revision, 1);
        assert_eq!(
            pending.hash,
            Some(digest(&FileDigest::of(b"late edit").sha256))
        );
        assert_ne!(pending.mutation_id, s.commit.borrow()["mutationId"]);
        assert_eq!(a.writer().files.borrow()[PATH], b"late edit");
    }
}

#[test]
fn slow_page_read_renews_the_same_lease() {
    let s = Rc::default();
    let a = Client::new(&s);
    let file = repeated_digest();
    assert_eq!(block_on(a.blocks().push(id(2), PATH, 0, file)), Ok(33));
    s.manifest.read_delay.set(500_000);
    s.manifest.writes.borrow_mut().clear();
    assert_eq!(block_on(a.blocks().push(id(2), PATH, 1, file)), Ok(33));
    assert_eq!(s.manifest.renewals.get(), 1);
    assert!(s.manifest.lease.borrow().is_none());
    assert_eq!(*s.manifest.writes.borrow(), ["manifest"]);
}

#[test]
fn replacement_upload_reuses_the_verified_base() {
    for missing in [false, true] {
        let s = Rc::default();
        let a = Client::new(&s);
        let mut bytes = sample();
        assert_eq!(a.push(0, &bytes), Ok(33));
        s.manifest.writes.borrow_mut().clear();
        *bytes.last_mut().unwrap() ^= 1;
        s.manifest.interrupt.set(true);
        s.status_error.set(Some("disconnected"));
        assert!(a.push(1, &bytes).is_err());
        s.status_error.set(missing.then_some("upload_not_found"));
        s.reject_once.set(missing.then_some("invalid_upload"));
        assert_eq!(a.push(1, &bytes), Ok(33));
        // The changed tail still fits the retry cache. A missing transfer
        // instead uses receipt lookup and a fresh plan after invalid_upload.
        assert!(!s.cancelled.get());
        assert_eq!(*s.manifest.writes.borrow(), ["block", "manifest"]);
        assert!(s.manifest.lease.borrow().is_none());
    }
}

pub(super) enum Sink {
    Small(manifest::BufferedDownload<Vec<u8>>, Client),
    Counting(usize),
}
impl Sink {
    pub(super) fn open(
        c: &Client,
        grant: &Grant<Client>,
        file: FileDigest,
    ) -> Result<Self, String> {
        if c.0.server.manifest.counting.get() {
            Ok(Self::Counting(0))
        } else {
            Ok(Self::Small(
                manifest::BufferedDownload::new::<Client>(grant, file)?,
                c.clone(),
            ))
        }
    }
}
impl manifest::Stage<Client> for Sink {
    async fn index(self, records: &[Block]) -> Result<Self, String> {
        assert!(matches!(self, Self::Counting(_)));
        assert_eq!(records.len(), COUNT);
        Ok(self)
    }
    async fn append(self, bytes: Vec<u8>) -> Result<Self, String> {
        match self {
            Self::Small(s, client) => {
                let storage = &client.0.server.manifest;
                storage.appends.update(|n| n + 1);
                client.0.now.update(|now| now + storage.append_delay.get());
                if storage.stall_append_at.get() == storage.requests.borrow().len() {
                    client.0.now.update(|now| now + 900_000);
                }
                Ok(Self::Small(
                    manifest::Stage::<Client>::append(s, bytes).await?,
                    client,
                ))
            }
            Self::Counting(n) => Ok(Self::Counting(n + bytes.len())),
        }
    }
    async fn publish(
        self,
        host: &Client,
        path: &str,
        expected: Option<&str>,
        operation: Id,
        journal: impl Future<Output = Result<bool, String>>,
    ) -> Result<bool, String> {
        match self {
            Self::Small(s, _) => {
                manifest::Stage::publish(s, host, path, expected, operation, journal).await
            }
            Self::Counting(n) => {
                assert_eq!(n, MIN_BLOCK * COUNT);
                Err("declined after full verification".into())
            }
        }
    }
}

#[test]
fn download_restarts_from_root_and_releases_every_lease() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    let data = sample();
    assert_eq!(a.push(0, &data), Ok(33));
    let remote = s.remote();
    let store = &s.manifest;
    store.fail_at.set(3);
    assert_eq!(
        block_on(b.blocks().install(&remote)),
        Err("interrupted".into())
    );
    assert!(store.lease.borrow().is_none());
    assert!(b.writer().files.borrow().is_empty());
    assert_eq!(b.state().base.revision, 0);
    assert_eq!(b.state().remote.unwrap().revision, 1);
    store.read_delay.set(500_000);
    let restarted = Client::new(&s);
    restarted.0.next.set(1000);
    b.0.tables.reopen_into(&restarted.0.tables);
    block_on(restarted.blocks().install(&remote)).unwrap();
    assert_eq!(restarted.writer().files.borrow()[PATH], data);
    assert_eq!(restarted.state().base, a.state().base);
    assert_ne!(store.reads.borrow()[0], store.reads.borrow()[1]);
    assert!(store.lease.borrow().is_none());
    // Each 500-second GET crosses the halfway point, including the
    // final one before handing its bytes to the private writer.
    assert_eq!(store.renewals.get(), 3);
    block_on(restarted.blocks().install(&remote)).unwrap();
    let requests = store.requests.borrow();
    assert_eq!(requests.len(), 6);
    assert_eq!(&requests[..3], &requests[3..]);
    assert_eq!(restarted.budget().usage().reserved, 0.);
}

#[test]
fn wrong_root_or_membership_or_corrupt_block_never_installs() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    assert_eq!(a.push(0, &sample()), Ok(33));
    let mut remote = s.remote();
    let store = &s.manifest;
    let root = *remote.content_ref.root_id();
    remote.content_ref = ContentRef::Block(root);
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert!(store.reads.borrow().is_empty());
    let remote = s.remote();
    let original = store.members.borrow()[&root].clone();
    for field in ["blobId", "sizeBytes", "kind"] {
        store.members.borrow_mut().get_mut(&root).unwrap()[0][field] = json!(id(555));
        assert!(block_on(b.blocks().install(&remote)).is_err());
        assert!(store.lease.borrow().is_none());
        store.members.borrow_mut().insert(root, original.clone());
    }
    store.wrong_cursor.set(true);
    assert!(block_on(b.blocks().install(&remote)).is_err());
    store.wrong_cursor.set(false);
    let last: Id = original[1]["blobId"].as_str().unwrap().parse().unwrap();
    store.objects.borrow_mut().get_mut(&last).unwrap()[20] ^= 1;
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert!(store.lease.borrow().is_none());
    assert!(b.writer().files.borrow().is_empty());
    assert_eq!(b.state().base.revision, 0);
    assert_eq!(b.budget().usage().reserved, 0.);
}

#[test]
fn lease_expiry_during_an_append_discards_the_attempt_even_after_the_last_get() {
    for request in [2, 3] {
        let s = Rc::default();
        let bytes = sample();
        Client::new(&s).push(0, &bytes).unwrap();
        let reader = Client::with_budget(&s, pricing::mobile(64 << 20));
        let remote = s.remote();
        let store = &s.manifest;
        store.stall_append_at.set(request);
        assert_eq!(
            crate::test_support::run_ready(reader.blocks().install(&remote)),
            Err("Manifest read lease expired".into())
        );
        assert_eq!(store.requests.borrow().len(), request);
        assert!(store.lease.borrow().is_none());
        assert!(reader.writer().files.borrow().is_empty());
        assert_eq!(reader.state().base.revision, 0);
        assert_eq!(reader.budget().usage().reserved, 0.);
        store.stall_append_at.set(0);
        let restarted = Client::with_budget(&s, pricing::mobile(64 << 20));
        reader.0.tables.reopen_into(&restarted.0.tables);
        restarted.0.next.set(600);
        assert_eq!(restarted.state().remote.unwrap().revision, 1);
        s.page(12, false);
        s.page(12, true);
        crate::test_support::run_ready(restarted.queue().pull(None)).unwrap();
        assert_eq!(restarted.0.cursor.get(), 12);
        assert_eq!(
            store.requests.borrow()[request],
            *remote.content_ref.root_id()
        );
        assert_ne!(store.reads.borrow()[0], store.reads.borrow()[1]);
        assert_eq!(restarted.writer().files.borrow()[PATH], bytes);
    }
}

#[test]
fn paged_download_checks_each_parent_and_fetches_one_block_for_a_run() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    let file = repeated_digest();
    assert_eq!(block_on(a.blocks().push(id(2), PATH, 0, file)), Ok(33));
    let remote = s.remote();
    let store = &s.manifest;
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert!(store.reads.borrow().is_empty());
    store.counting.set(true);
    // Corrupt the encrypted page itself, before fetching any of its blocks.
    let flip_page = || store.objects.borrow_mut().get_mut(&id_for_page()).unwrap()[20] ^= 1;
    flip_page();
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert_eq!(
        store.requests.borrow().as_slice(),
        [*remote.content_ref.root_id(), id_for_page()]
    );
    assert!(store.lease.borrow().is_none());
    assert!(b.writer().files.borrow().is_empty());
    assert_eq!(b.budget().usage().reserved, 0.);
    flip_page();
    store.requests.borrow_mut().clear();
    let child = store
        .members
        .borrow_mut()
        .get_mut(&id_for_page())
        .unwrap()
        .pop()
        .unwrap();
    assert!(block_on(b.blocks().install(&remote)).is_err());
    assert_eq!(store.requests.borrow().len(), 2);
    store
        .members
        .borrow_mut()
        .get_mut(&id_for_page())
        .unwrap()
        .push(child);
    store.requests.borrow_mut().clear();
    // The counting stage refuses publication only after the complete file
    // length and digest, including all 257 occurrences, have been checked.
    assert_eq!(
        block_on(b.blocks().install(&remote)),
        Err("declined after full verification".into())
    );
    assert_eq!(store.requests.borrow()[2..], [id(201)]);
    assert!(store.lease.borrow().is_none());
    assert_eq!(b.state().base.revision, 0);
    assert_eq!(b.budget().usage().reserved, 0.);
}

#[test]
fn a_slow_repeated_tail_renews_before_the_final_append_without_another_get() {
    let server = Rc::default();
    let bytes = vec![0; 2 * MAX_BLOCK];
    Client::new(&server).push(0, &bytes).unwrap();
    let reader = Client::with_budget(&server, pricing::mobile(64 << 20));
    let storage = &server.manifest;
    storage.append_delay.set(500_000);
    crate::test_support::run_ready(reader.blocks().install(&server.remote())).unwrap();
    assert_eq!(storage.requests.borrow().len(), 2);
    assert_eq!(storage.appends.get(), 2);
    assert_eq!(storage.renewals.get(), 1);
    assert!(storage.lease.borrow().is_none());
    assert_eq!(reader.writer().files.borrow()[PATH], bytes);
    assert_eq!(reader.budget().usage().reserved, 0.);
}

#[test]
fn repeated_blocks_keep_their_order_and_a_failed_append_never_publishes() {
    let server = Rc::default();
    let writer = Client::new(&server);
    let mut bytes = vec![0; 2 * MAX_BLOCK];
    bytes.extend_from_slice(b"different tail");
    writer.push(0, &bytes).unwrap();
    let remote = server.remote();
    let storage = &server.manifest;
    assert_eq!(*storage.writes.borrow(), ["block", "block", "manifest"]);

    for snapshot in [false, true] {
        let reader = Client::with_budget(&server, pricing::mobile(64 << 20));
        if snapshot {
            reader.0.upload_limit.set(u32::MAX.into());
        }
        storage.requests.borrow_mut().clear();
        storage.stall_append_at.set(2);
        assert_eq!(
            crate::test_support::run_ready(reader.blocks().install(&remote)),
            Err("Manifest read lease expired".into())
        );
        assert!(reader.writer().files.borrow().is_empty());
        assert!(storage.lease.borrow().is_none());
        assert_eq!(reader.budget().usage().reserved, 0.);

        storage.stall_append_at.set(0);
        storage.requests.borrow_mut().clear();
        crate::test_support::run_ready(reader.blocks().install(&remote)).unwrap();
        assert_eq!(storage.requests.borrow().len(), 3);
        assert_eq!(reader.writer().files.borrow()[PATH], bytes);
        assert_eq!(reader.state().base, writer.state().base);
        assert!(storage.lease.borrow().is_none());
        assert_eq!(reader.budget().usage().reserved, 0.);
    }
}

fn installed_snapshot(server: &Rc<Server>) -> (Client, Client, Vec<u8>) {
    let sender = Client::new(server);
    let receiver = Client::with_budget(server, pricing::mobile(96 << 20));
    receiver.writer().compare_bytes.set(true);
    receiver.0.upload_limit.set(u32::MAX.into());
    let data = vec![b'a'; MAX_BLOCK + 256];
    sender.push(0, &data).unwrap();
    crate::test_support::run_ready(receiver.blocks().install(&server.remote())).unwrap();
    (sender, receiver, data)
}

#[test]
fn matching_local_ranges_skip_only_the_unchanged_manifest_blocks() {
    let server = Rc::default();
    let (sender, receiver, mut data) = installed_snapshot(&server);
    let initial = server.manifest.requests.take();
    assert_eq!(initial.len(), 3); // root and two blocks

    *data.last_mut().unwrap() ^= 1;
    sender.push(1, &data).unwrap();
    server.manifest.requests.borrow_mut().clear();
    crate::test_support::run_ready(receiver.blocks().install(&server.remote())).unwrap();
    let tail = server.manifest.requests.take();
    assert_eq!(tail.len(), 2);
    assert!(!tail.contains(&initial[1]));
    assert_eq!(receiver.writer().files.borrow()[PATH], data);

    // A changed first block must not prevent reuse at a nonzero offset.
    data[0] ^= 1;
    sender.push(2, &data).unwrap();
    server.manifest.requests.borrow_mut().clear();
    crate::test_support::run_ready(receiver.blocks().install(&server.remote())).unwrap();
    let head = server.manifest.requests.take();
    assert_eq!(head.len(), 2);
    assert!(!head.contains(&tail[1]));
    assert_eq!(receiver.writer().files.borrow()[PATH], data);
    assert_eq!(receiver.state().base, sender.state().base);
    assert!(server.manifest.lease.borrow().is_none());
    assert_eq!(receiver.budget().usage().reserved, 0.);
}

#[test]
fn a_reused_snapshot_cannot_overwrite_an_edit_during_the_remaining_download() {
    let server = Rc::default();
    let (sender, receiver, mut data) = installed_snapshot(&server);
    *data.last_mut().unwrap() ^= 1;
    sender.push(1, &data).unwrap();
    server.manifest.requests.borrow_mut().clear();
    server.manifest.edit_at.set(2); // after the verified prefix, during the tail GET
    assert!(crate::test_support::run_ready(receiver.blocks().install(&server.remote())).is_err());
    assert_eq!(server.manifest.requests.borrow().len(), 2);
    assert_eq!(receiver.writer().files.borrow()[PATH], b"concurrent edit");
    assert_eq!(receiver.state().base.revision, 1);
    assert!(server.manifest.lease.borrow().is_none());
    assert_eq!(receiver.budget().usage().reserved, 0.);
}

#[test]
fn concurrent_create_or_replacement_never_overwrites_local_bytes() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    let mut data = sample();
    assert_eq!(a.push(0, &data), Ok(33));
    let collision = Client::new(&s);
    collision.writer().race.set(true);
    assert!(block_on(collision.blocks().install(&s.remote())).is_err());
    assert_eq!(collision.writer().files.borrow()[PATH], b"editor");
    block_on(b.blocks().install(&s.remote())).unwrap();
    *data.last_mut().unwrap() ^= 1;
    assert_eq!(a.push(1, &data), Ok(33));
    s.manifest.requests.borrow_mut().clear();
    s.manifest.edit_at.set(2);
    assert!(block_on(b.blocks().install(&s.remote())).is_err());
    assert_eq!(b.writer().files.borrow()[PATH], b"concurrent edit");
    assert_eq!(b.state().base.revision, 1);
    assert!(s.manifest.lease.borrow().is_none());
}

#[test]
fn individually_authenticated_blocks_cannot_hide_a_wrong_file_digest() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    let bytes = sample();
    assert_eq!(a.push(0, &bytes), Ok(33));
    let mut remote = s.remote();
    let cipher = a.cipher().v3(id(1), KeyVersion::MIN);
    let old = *remote.content_ref.root_id();
    let file = FileDigest::of(&bytes);
    let original =
        block_on(cipher.open_manifest(old, file, &s.manifest.objects.borrow()[&old])).unwrap();
    let bad = FileDigest {
        sha256: [0; 32],
        ..file
    };
    let manifest = Manifest::new(
        KeyVersion::MIN,
        bad,
        original.manifest().count(),
        original.manifest().members().clone(),
    )
    .unwrap();
    let root = id(501);
    let body = block_on(cipher.seal_manifest(root, &manifest)).unwrap();
    remote.content_ref = ContentRef::Manifest(root);
    remote.root_cipher_bytes = body.len() as u64;
    let revision = Revision {
        entry_id: remote.entry_id,
        revision: remote.revision,
        op: Operation::Upsert,
        content_ref: Some(remote.content_ref),
    };
    remote.encrypted_metadata = block_on(cipher.seal_revision(
        revision,
        &Metadata {
            path: PATH.into(),
            length: Some(bad.length),
            sha256: Some(bad.sha256),
            content_key_version: Some(KeyVersion::MIN),
        },
    ))
    .unwrap();
    s.manifest.objects.borrow_mut().insert(root, body);
    let children = s.manifest.members.borrow()[&old].clone();
    s.manifest.members.borrow_mut().insert(root, children);
    assert_eq!(
        block_on(b.blocks().install(&remote)),
        Err("Assembled file does not match revision".into())
    );
    assert!(s.manifest.lease.borrow().is_none());
    assert!(b.writer().files.borrow().is_empty());
    assert_eq!(b.state().base.revision, 0);
}

#[test]
fn manifest_echo_and_post_install_replay_do_not_download_twice() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    s.wrong_ack.set(true);
    let bytes = sample();
    assert!(a.push(0, &bytes).is_err());
    let remote = s.remote();
    block_on(a.blocks().install(&remote)).unwrap();
    assert!(a.state().dirty.is_none());
    assert!(s.manifest.reads.borrow().is_empty());
    s.manifest.fail_at.set(2);
    assert!(block_on(b.blocks().install(&remote)).is_err());
    b.write(&bytes);
    b.0.writes.set(manifest::Writes::default());
    block_on(b.blocks().install(&remote)).unwrap();
    assert_eq!(a.state().base, b.state().base);
    assert_eq!(s.manifest.reads.borrow().len(), 1);
}

#[test]
fn cancelled_download_releases_lease_and_reservation() {
    for scheduled in [false, true] {
        let s = Rc::default();
        let a = Client::new(&s);
        let b = if scheduled {
            Client::with_budget(&s, pricing::mobile(64 << 20))
        } else {
            Client::new(&s)
        };
        assert_eq!(a.push(0, &sample()), Ok(33));
        s.manifest.cancel_at.set(2);
        assert_eq!(
            block_on(b.blocks().install(&s.remote())),
            Err("cancelled".into())
        );
        assert!(s.manifest.lease.borrow().is_none());
        assert_eq!(b.budget().usage().reserved, 0.);
        assert!(b.writer().files.borrow().is_empty());
        assert_eq!(b.state().base.revision, 0);
    }
}

#[test]
fn membership_pagination_is_scoped_to_the_declaring_page() {
    let s = Rc::default();
    let a = Client::new(&s);
    let b = Client::new(&s);
    let file = repeated_digest();
    let page_id = id(800);
    let root = id(801);
    let records = (0..COUNT)
        .map(|n| Block {
            id: id(1000 + n as u32),
            length: MIN_BLOCK as u32,
            sha256: [1; 32],
        })
        .collect::<Vec<_>>();
    let page = Page::new(records).unwrap();
    let manifest = Manifest::new(
        KeyVersion::MIN,
        file,
        COUNT as u32,
        Members::Pages(vec![page.descriptor(page_id, 0, 0)]),
    )
    .unwrap();
    let cipher = a.cipher().v3(id(1), KeyVersion::MIN);
    let encrypted = block_on(cipher.seal_page(page_id, &page)).unwrap();
    let manifest_bytes = block_on(cipher.seal_manifest(root, &manifest)).unwrap();
    let revision = Revision {
        entry_id: id(2),
        revision: 1,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::Manifest(root)),
    };
    let target = File {
        revision,
        file,
        path: PATH.into(),
        version: KeyVersion::MIN,
    };
    let remote = Remote {
        entry_id: id(2),
        revision: 1,
        updated_at: 1.,
        deleted: false,
        content_ref: ContentRef::Manifest(root),
        root_cipher_bytes: manifest_bytes.len() as u64,
        encrypted_metadata: block_on(cipher.seal_revision(revision, &target.metadata())).unwrap(),
    };
    s.status.replace(json!({"root":{"kind":"manifest"}}));
    let store = &s.manifest;
    store.counting.set(true);
    store.members.borrow_mut().insert(
        root,
        vec![json!({"blobId":page_id,"sizeBytes":encrypted.len(),"kind":"page"})],
    );
    let children = page
        .records()
        .iter()
        .map(|r| json!({"blobId":r.id,"sizeBytes":MIN_BLOCK+32,"kind":"block"}))
        .collect();
    store.members.borrow_mut().insert(page_id, children);
    store
        .objects
        .borrow_mut()
        .extend([(root, manifest_bytes), (page_id, encrypted)]);
    store.wrong_cursor.set(true);
    // A malformed continuation must not be followed.
    assert!(block_on(b.blocks().install(&remote)).is_err());
    store.wrong_cursor.set(false);
    store.requests.borrow_mut().clear();
    store.fail_at.set(3);
    assert_eq!(
        block_on(b.blocks().install(&remote)),
        Err("interrupted".into())
    );
    assert_eq!(*store.requests.borrow(), [root, page_id, id(1000)]);
    assert!(store.lease.borrow().is_none());
}

#[test]
fn snapshot_manifests_cross_the_block_limit_and_restart_exclusively() {
    for length in [MAX_BLOCK - 1, MAX_BLOCK, MAX_BLOCK + 1, 10 << 20] {
        let server = Rc::default();
        let sender = Client::new(&server);
        let mut bytes = sample();
        bytes.resize(length, 0);
        sender.push(0, &bytes).unwrap();
        let remote = server.remote();
        assert!(matches!(remote.content_ref, ContentRef::Manifest(_)));
        let exclusive = length > MAX_BLOCK;
        let budget = pricing::mobile(if exclusive { 32 << 20 } else { 64 << 20 });
        let reader = Client::with_budget(&server, budget.clone());
        reader.0.upload_limit.set(u32::MAX.into());
        if exclusive {
            let first = Client::with_budget(&server, pricing::mobile(32 << 20));
            first.0.upload_limit.set(u32::MAX.into());
            server.manifest.cancel_at.set(2);
            assert_eq!(
                crate::test_support::run_ready(first.blocks().install(&remote)),
                Err("cancelled".into())
            );
            assert!(first.writer().files.borrow().is_empty());
            assert!(server.manifest.lease.borrow().is_none());
            assert_eq!(first.budget().usage().reserved, 0.);
            first.0.tables.reopen_into(&reader.0.tables);
            reader.0.next.set(1000);
        }
        budget.enable_metrics();
        crate::test_support::run_ready(reader.blocks().install(&remote)).unwrap();
        let peak = (4 << 20) + length + 4 * length.min(MAX_BLOCK);
        assert_eq!(budget.metrics().unwrap().peak_charged, peak as f64);
        assert_eq!(budget.usage().reserved, 0.);
        assert_eq!(reader.state().base, sender.state().base);
        assert_eq!(reader.writer().files.borrow()[PATH], bytes);
    }
}

#[test]
fn buffered_pages_reject_conflicting_descriptors_for_the_same_block() {
    let reader = Client::new(&Rc::default());
    let grant = block_on(reader.budget().request_bulk(SLOT)).unwrap();
    let stage = manifest::BufferedDownload::new::<Client>(&grant, FileDigest::of(b"x")).unwrap();
    let block = Block {
        id: id(1),
        length: 1,
        sha256: [1; 32],
    };
    let stage = block_on(manifest::Stage::<Client>::index(stage, &[block])).unwrap();
    let stage = block_on(manifest::Stage::<Client>::index(stage, &[block])).unwrap();
    let changed = Block {
        sha256: [2; 32],
        ..block
    };
    assert!(block_on(manifest::Stage::<Client>::index(stage, &[changed])).is_err());
}
