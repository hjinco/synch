//! Manifest v1 reuse example shared by native and Wasm tests.
use std::collections::BTreeMap;
use sync_content::v3::{
    partition::Summary,
    plan::{Builder, Host, MemoryIndex, Origin, PlannedPage, Previous, Root, Scope},
    *,
};

pub(super) fn id(n: u32) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}
pub(super) fn scope() -> Scope {
    Scope {
        vault: id(1),
        entry: id(2),
        key_version: KeyVersion::new(3).unwrap(),
    }
}

pub(super) fn block(n: u32) -> Block {
    Block {
        id: id(n),
        length: MIN_BLOCK as u32,
        sha256: FileDigest::of(&n.to_be_bytes()).sha256,
    }
}

pub(super) fn file(count: usize) -> FileDigest {
    FileDigest {
        length: count as u64 * MIN_BLOCK as u64,
        sha256: [42; 32],
    }
}

#[derive(Default)]
pub(super) struct Journal {
    pub(super) next: u32,
    pub(super) pages: BTreeMap<Id, Page>,
    pub(super) staged: Vec<PlannedPage>,
}

impl Host for Journal {
    type Error = &'static str;
    fn fresh_id(&mut self) -> Result<Id, Self::Error> {
        self.next += 1;
        Ok(id(self.next))
    }
    async fn load_page(&mut self, id: Id) -> Result<Page, Self::Error> {
        self.pages.get(&id).cloned().ok_or("missing page")
    }
    async fn stage_page(&mut self, page: PlannedPage) -> Result<(), Self::Error> {
        self.pages.insert(page.descriptor.id, page.page.clone());
        self.staged.push(page);
        Ok(())
    }
}

pub(super) async fn build(
    mut journal: Journal,
    previous: Option<(Scope, Previous<'_>)>,
    values: &[u32],
) -> (Root, Journal) {
    journal.staged.clear();
    let mut plan = Builder::new(scope(), MemoryIndex::default(), journal, previous)
        .await
        .unwrap();
    for &n in values {
        plan.push(block(n).file()).await.unwrap();
    }
    let file = match values {
        [] => FileDigest::of(&[]),
        [one] => block(*one).file(),
        _ => file(values.len()),
    };
    plan.finish(Summary {
        file,
        cuts: values.len() as u32,
    })
    .await
    .unwrap()
}

pub async fn exercise() {
    let mut values: Vec<_> = (1..=2048).collect();
    let (
        Root::Manifest {
            id: m10,
            manifest: old,
            ..
        },
        journal,
    ) = build(Journal::default(), None, &values).await
    else {
        panic!()
    };
    let p = journal.staged[0].descriptor.id;
    let q = journal.staged[1].descriptor.id;
    assert_eq!(journal.next, 2051);
    values[1500] = 9999;
    let (
        Root::Manifest {
            id: m11,
            manifest: edited,
            origins,
        },
        journal,
    ) = build(
        journal,
        Some((scope(), Previous::Manifest(m10, &old))),
        &values,
    )
    .await
    else {
        panic!()
    };
    assert_eq!(journal.next, 2054);
    assert_eq!(origins, [Origin::Verified, Origin::Fresh]);
    assert_eq!(journal.staged[0].descriptor.id, p);
    let r = journal.staged[1].descriptor.id;
    assert_ne!(r, q);
    values.rotate_left(PAGE_SIZE);
    let (_, journal) = build(
        journal,
        Some((scope(), Previous::Manifest(m11, &edited))),
        &values,
    )
    .await;
    assert_eq!(journal.next, 2055);
    assert_eq!(journal.staged[0].descriptor.id, r);
    assert_eq!(journal.staged[1].descriptor.id, p);
    let (Root::Manifest { id, manifest, .. }, journal) =
        build(Journal::default(), None, &vec![1; 2048]).await
    else {
        panic!()
    };
    assert_eq!(journal.staged[0].blocks[0], Origin::Fresh);
    assert!(
        journal.staged[0].blocks[1..]
            .iter()
            .chain(&journal.staged[1].blocks)
            .all(|origin| *origin == Origin::Repeated)
    );
    let (_, journal) = build(
        journal,
        Some((scope(), Previous::Manifest(id, &manifest))),
        &vec![1; 3072],
    )
    .await;
    let [a, b, c] = &journal.staged[..] else {
        panic!()
    };
    assert_ne!(a.descriptor.id, b.descriptor.id);
    assert_eq!(
        (a.origin, b.origin, c.origin),
        (Origin::Verified, Origin::Verified, Origin::Fresh)
    );
}
