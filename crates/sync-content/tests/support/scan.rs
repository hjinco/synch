//! Same fragmented edit with native SQLite and the plugin's Wasm/Dexie port.
use std::marker::PhantomData;
use sync_content::v3::{
    Block, FileDigest, Id, KeyVersion, MAX_BLOCK, Manifest, Members, Page,
    plan::{Host, Index, Origin, PlannedPage, Previous, Root, Scan, Scope},
};

fn id(n: u8) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}

struct Inline<E>(u8, PhantomData<E>);

impl<E: From<&'static str>> Host for Inline<E> {
    type Error = E;
    fn fresh_id(&mut self) -> Result<Id, E> {
        self.0 += 1;
        Ok(id(self.0))
    }
    async fn load_page(&mut self, _: Id) -> Result<Page, E> {
        panic!("unexpected page read")
    }
    async fn stage_page(&mut self, _: PlannedPage) -> Result<(), E> {
        panic!("unexpected page write")
    }
}

pub async fn exercise<I: Index>(
    index: I,
    fragment: usize,
) -> Result<(Scope, Id, Manifest), I::Error>
where
    I::Error: From<&'static str>,
{
    let scope = Scope {
        vault: id(10),
        entry: id(11),
        key_version: KeyVersion::new(7).unwrap(),
    };
    let zeros = vec![0; MAX_BLOCK];
    let first = Block {
        id: id(1),
        length: MAX_BLOCK as u32,
        sha256: FileDigest::of(&zeros).sha256,
    };
    let length = 2 * MAX_BLOCK as u64 + 1;
    let mut scan = Scan::new(
        scope,
        index,
        Inline::<I::Error>(1, PhantomData),
        Some((scope, Previous::Block(first))),
        length,
    )
    .await?;
    for _ in 0..2 {
        for bytes in zeros.chunks(fragment) {
            scan.push(bytes).await?;
        }
    }
    scan.push(&[0x42]).await?;
    let (root, host) = scan.finish().await?;
    let Root::Manifest {
        id: root_id,
        manifest,
        origins,
    } = root
    else {
        panic!("missing manifest")
    };
    assert_eq!(host.0, 3);
    assert_eq!(root_id, id(3));
    assert_eq!(origins, [Origin::Verified, Origin::Verified, Origin::Fresh]);
    assert_eq!(manifest.file().length, length);
    let hash: String = manifest
        .file()
        .sha256
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(
        hash,
        "4f73c2d14038d60fff7d8cd088c9e37ab258481e666748157f37db169f85910b"
    );
    let Members::Blocks(blocks) = manifest.members() else {
        panic!("expected inline blocks")
    };
    assert_eq!(blocks[..2], [first, first]);
    assert_eq!(blocks[2].file(), FileDigest::of(&[0x42]));
    manifest.check_members(&[id(1), id(2)])?;
    Ok((scope, root_id, manifest))
}
