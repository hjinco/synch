use super::*;

#[path = "../../../../../../sync-content/tests/support/prior.rs"]
mod prior;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Fault {
    Open,
    Write,
    Lookup,
    InvalidPage,
}

pub(crate) struct Spill {
    pages: RefCell<BTreeMap<Id, Page>>,
    fault: Option<Fault>,
}

impl manifest::Scratch for Spill {
    type Error = String;
    type Index = plan::MemoryIndex;
    fn full(error: &String) -> bool {
        error == "Scratch full"
    }
    fn index(&self) -> Self::Index {
        plan::MemoryIndex::default()
    }
    async fn remember(&self, id: Id, page: Page) -> Result<(), String> {
        if self.fault == Some(Fault::Write) {
            return Err("Scratch full".into());
        }
        assert!(self.pages.borrow_mut().insert(id, page).is_none());
        Ok(())
    }
    async fn load(&self, id: Id) -> Result<Page, String> {
        match self.fault {
            Some(Fault::Lookup) => return Err("Scratch full".into()),
            Some(Fault::InvalidPage) => return Err("Invalid page".into()),
            _ => {}
        }
        self.pages
            .borrow()
            .get(&id)
            .cloned()
            .ok_or("Missing test page".into())
    }
    async fn close(self) -> Result<(), String> {
        let expected = if self.fault == Some(Fault::Write) {
            0
        } else {
            5
        };
        assert_eq!(self.pages.borrow().len(), expected);
        Ok(())
    }
}
impl manifest::SnapshotHost for Client {
    type Scratch = Spill;
    async fn open_scratch(&self) -> Result<Option<Spill>, String> {
        if self.0.server.manifest.scratch_error.get() == Some(Fault::Open) {
            return Err("Scratch full".into());
        }
        Ok(Some(Spill {
            pages: RefCell::default(),
            fault: self.0.server.manifest.scratch_error.get(),
        }))
    }
}

#[test]
fn unavailable_scratch_skips_the_base_before_partitioning() {
    block_on(async {
        for error in [Fault::Open, Fault::Write] {
            let server = Rc::default();
            let client = Client::new(&server);
            server.manifest.scratch_error.set(Some(error));
            client.write(b"note");
            let grant = client.budget().request_bulk(SLOT).await.unwrap();
            let file = FileDigest::of(b"note");
            let mut source = manifest::Buffered::open(client.clone(), &grant, PATH, file)
                .await
                .unwrap();
            assert!(source.prepare_previous(4).await.unwrap());
            let prepared = source.prepare_previous(5).await.unwrap();
            assert_eq!(prepared, error == Fault::Write);
            if prepared {
                let page = Page::new(vec![Block {
                    id: id(100),
                    length: MIN_BLOCK as u32,
                    sha256: [2; 32],
                }])
                .unwrap();
                assert!(!source.remember(id(99), page).await.unwrap());
            }
            assert_eq!(
                source.plan(prior::scope(), None).await.unwrap().file(),
                file
            );
            assert_eq!(client.0.snapshot_reads.get(), 1);
        }
    });
}

#[test]
fn only_scratch_space_errors_allow_replanning_without_reuse() {
    block_on(async {
        for error in [Fault::Lookup, Fault::InvalidPage] {
            let server = Rc::default();
            let client = Client::new(&server);
            server.manifest.scratch_error.set(Some(error));
            let bytes = b"new";
            client.write(bytes);
            let budget = client.budget();
            let grant = budget.request_bulk(SLOT).await.unwrap();
            let mut source =
                manifest::Buffered::open(client.clone(), &grant, PATH, FileDigest::of(bytes))
                    .await
                    .unwrap();
            assert!(source.prepare_previous(5).await.unwrap());
            let base = prior::base(5, async |id, page| {
                source.remember(id, page).await.map(drop)
            })
            .await
            .unwrap();
            let root = source
                .plan(
                    prior::scope(),
                    Some(plan::Previous::Manifest(prior::id(20), &base)),
                )
                .await;
            if error == Fault::Lookup {
                let plan::Root::Block(assignment) = root.unwrap() else {
                    panic!("expected direct block")
                };
                assert_eq!(assignment.origin, Origin::Fresh);
                assert_eq!(assignment.block.file(), FileDigest::of(bytes));
            } else {
                assert_eq!(root.err().as_deref(), Some("Invalid page"));
            }
            assert_eq!(client.0.snapshot_reads.get(), 1);
        }
    });
}

#[test]
fn buffered_edit_reuses_a_late_block_and_cannot_publish_a_stale_snapshot() {
    block_on(async {
        let bytes = prior::edit();
        let budget = super::super::pricing::mobile(64 << 20);
        let a = Client::with_budget(&Rc::default(), budget.clone());
        a.write(&bytes);
        let cost = a.blocks().upload_cost(PATH, bytes.len() as u64).unwrap();
        let grant = budget.request_bulk(cost.bytes).await.unwrap();
        let mut source = manifest::Buffered::open(a.clone(), &grant, PATH, FileDigest::of(&bytes))
            .await
            .unwrap();
        assert!(source.prepare_previous(5).await.unwrap());
        let base = prior::base(5, async |id, page| {
            source.remember(id, page).await.map(drop)
        })
        .await
        .unwrap();
        let root = source
            .plan(
                prior::scope(),
                Some(plan::Previous::Manifest(prior::id(20), &base)),
            )
            .await
            .unwrap();
        prior::check(root, &bytes);
        let mut changed = bytes;
        changed[0] ^= 1;
        a.write(&changed);
        assert_eq!(source.read(0, 1).await.unwrap(), [changed[0] ^ 1]);
        assert_eq!(a.0.snapshot_reads.get(), 1);
        source.release_bytes();
        assert!(source.check().await.is_err());
        drop(source);
        drop(grant);
        assert_eq!(budget.usage().reserved, 0.);
    });
}
