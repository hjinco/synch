//! The same small edit replaces a synthetic multi-GiB base on both hosts.
//! Construct metadata one page at a time. Only the edit needs real bytes.
use sync_content::v3::{
    Block, FileDigest, Id, KeyVersion, MIN_BLOCK, Manifest, Members, PAGE_SIZE, Page,
    plan::{Origin, Root, Scope},
};

pub fn id(n: usize) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}

pub fn scope() -> Scope {
    Scope {
        vault: id(10),
        entry: id(11),
        key_version: KeyVersion::MIN,
    }
}

// Repeat the first partition-v1 reference cut. The snapshot and upload
// buffers together fit the 56 MiB mobile bulk allowance.
const CUT: usize = 4_764_293;
fn first() -> Vec<u8> {
    let mut x = 0x13579bdfu32;
    let mut bytes: Vec<u8> = (0..=CUT)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 17;
            x ^= x << 5;
            (x >> 24) as u8
        })
        .collect();
    // FastCDC uses the next byte when choosing the boundary. Make the
    // first byte of each copy match that probe, including the final tail.
    bytes[0] = bytes.pop().unwrap();
    bytes
}

pub fn edit() -> Vec<u8> {
    let mut bytes = first();
    bytes.extend_from_within(..);
    bytes.push(bytes[0]);
    bytes
}

pub async fn base<E>(
    pages: usize,
    mut remember: impl AsyncFnMut(Id, Page) -> Result<(), E>,
) -> Result<Manifest, E> {
    let reused = Block {
        id: id(1),
        length: CUT as u32,
        sha256: FileDigest::of(&first()).sha256,
    };
    let mut descriptors = Vec::new();
    let mut length = 0;
    for i in 0..pages {
        let mut blocks: Vec<_> = (0..PAGE_SIZE)
            .map(|j| {
                let n = 10000 + i * PAGE_SIZE + j;
                Block {
                    id: id(n),
                    length: MIN_BLOCK as u32,
                    sha256: FileDigest::of(&(n as u64).to_be_bytes()).sha256,
                }
            })
            .collect();
        // Prefer the lowest matching UUID even when it arrives on the last page.
        if i == 0 {
            blocks[0] = Block {
                id: id(2),
                ..reused
            };
        } else if i == pages - 1 {
            blocks[0] = reused;
            blocks[1] = reused;
            blocks[2] = Block {
                id: id(2),
                ..reused
            };
        }
        let page = Page::new(blocks).unwrap();
        let key = id(100 + i);
        descriptors.push(page.descriptor(key, (i * PAGE_SIZE) as u64, length));
        length += page.length();
        remember(key, page).await?;
    }
    Ok(Manifest::new(
        scope().key_version,
        FileDigest {
            length,
            sha256: [7; 32],
        },
        (pages * PAGE_SIZE) as u32,
        Members::Pages(descriptors),
    )
    .unwrap())
}

pub fn check(root: Root, bytes: &[u8]) {
    let Root::Manifest {
        manifest, origins, ..
    } = root
    else {
        panic!("expected manifest")
    };
    assert_eq!(manifest.file(), FileDigest::of(bytes));
    assert_eq!(origins, [Origin::Verified, Origin::Verified, Origin::Fresh]);
    let Members::Blocks(blocks) = manifest.members() else {
        panic!("expected inline records")
    };
    assert_eq!(blocks[0].id, id(1));
    assert_eq!(blocks[0].file(), FileDigest::of(&bytes[..CUT]));
    assert_eq!(blocks[1], blocks[0]);
    assert_eq!(blocks[2].file(), FileDigest::of(&bytes[..1]));
}
