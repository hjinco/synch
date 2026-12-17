use super::*;
use manifest::Source;
use std::collections::BTreeMap;
use sync_content::v3::{
    MAX_BLOCK, MIN_BLOCK, Manifest, Members, Page,
    plan::{self, Origin},
};

#[derive(Default)]
pub(super) struct Storage {
    objects: RefCell<BTreeMap<Id, Vec<u8>>>,
    members: RefCell<BTreeMap<Id, Vec<Value>>>,
    writes: RefCell<Vec<String>>,
    lost: RefCell<Option<Vec<u8>>>,
    lose_seal: Cell<bool>,
    interrupt: Cell<bool>,
    lease: RefCell<Option<String>>,
    renewals: Cell<usize>,
    read_delay: Cell<u64>,
    expires: Cell<u64>,
    invalid_seal: Cell<bool>,
}

impl Storage {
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
            ("GET", "roots", Some("objects")) => {
                assert!(self.lease.borrow().is_some());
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
                json!({"nextBatch":batch+1,"missingIds":missing})
            }
            ("PUT", "transfers", Some("objects")) => {
                let id: Id = parts[6].parse().unwrap();
                let bytes = body.unwrap();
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
                response["parentId"] = status["root"]["blobId"].clone();
                let parent = response["parentId"]
                    .as_str()
                    .unwrap()
                    .parse::<Id>()
                    .unwrap();
                let mut children = self.members.borrow()[&parent].clone();
                for child in &mut children {
                    child["state"] = json!("missing");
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

fn sample() -> Vec<u8> {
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
        }
    }
}

#[test]
fn unsupported_sources_never_reserve_a_manifest() {
    let s = Rc::default();
    let a = Client::new(&s);

    let expected = FileDigest {
        length: MAX_BLOCK as u64 + 1,
        sha256: [0; 32],
    };
    assert!(block_on(a.blocks().push(id(2), PATH, 0, expected)).is_err());
    assert!(s.status.borrow().is_null());
}

// Exercise the paged wire format without retaining a large test file.
const COUNT: usize = 257;
fn id_for_page() -> Id {
    id(200)
}
pub(super) enum Snapshot {
    Inline(manifest::Buffered<Client>),
    Repeated(Page, bool),
}
impl Snapshot {
    pub(super) async fn open(
        client: Client,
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
                manifest::Buffered::open(client, path, expected).await?,
            ))
        }
    }
}
impl Source for Snapshot {
    type Error = String;
    type Bytes = Vec<u8>;
    async fn remember(&mut self, key: Id, page: Page) -> Result<(), String> {
        let Self::Repeated(expected, reused) = self else {
            panic!("unexpected previous page")
        };
        assert_eq!(key, id_for_page());
        assert_eq!(&page, expected);
        *reused = true;
        Ok(())
    }
    async fn plan(
        &mut self,
        scope: plan::Scope,
        previous: Option<plan::Previous<'_>>,
    ) -> Result<plan::Root, String> {
        match self {
            Self::Inline(s) => s.plan(scope, previous).await,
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
            Self::Inline(s) => s.read(offset, length).await,
            Self::Repeated(..) => Ok(vec![0; length as usize]),
        }
    }
    async fn check(&self) -> Result<(), String> {
        if let Self::Inline(s) = self {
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
    assert_eq!(a.state(), old);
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
fn save_during_manifest_commit_is_never_marked_clean() {
    let s = Rc::default();
    let a = Client::new(&s);
    s.edit_on_commit.set(true);
    assert!(a.push(0, &sample()).is_err());
    assert_eq!(a.writer().files.borrow()[PATH], b"late edit");
    assert_eq!(
        a.state().dirty.unwrap().mutation_id,
        s.commit.borrow()["mutationId"]
    );
    assert!(a.push(0, b"late edit").is_err());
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
        assert_eq!(s.cancelled.get(), !missing);
        assert_eq!(*s.manifest.writes.borrow(), ["block", "manifest"]);
        assert!(s.manifest.lease.borrow().is_none());
    }
}
