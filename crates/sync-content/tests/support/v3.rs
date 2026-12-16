//! The example Wasm peer and native fixture tests exercise the same API
//! against independently computed wire bytes (Node crypto + canonical CBOR).
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use sync_content::{
    ContentRef, Operation,
    crypto::{Cipher, Error},
    v3::{
        Block, EncryptedRevision, FileDigest, Id, KeyVersion, MAX_BLOCK, Manifest, Members,
        Metadata, PAGE_SIZE, Page, Revision,
    },
};
use sync_platform::{Bytes, Crypto};

fn id(n: u8) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub async fn exercise<C: Crypto>(cipher: &Cipher<C>) -> Result<Value, Error<C::Error>> {
    let version = KeyVersion::new(7).unwrap();
    let content = cipher.v3(id(10), version);
    let metadata = cipher.v3(id(10), KeyVersion::new(9).unwrap());
    let block = |n, b: &[u8]| Block {
        id: id(n),
        length: b.len() as u32,
        sha256: FileDigest::of(b).sha256,
    };
    let empty = block(3, &[]);
    let empty_bytes = content
        .seal_block(empty, &C::Bytes::from_vec(vec![]))
        .await?;
    assert_eq!(empty_bytes.len(), 32);
    assert!(content.open_block(empty, &empty_bytes).await?.is_empty());

    let bytes = b"synch\n";
    let note = block(2, bytes);
    let sealed = content
        .seal_block(note, &C::Bytes::from_vec(bytes.to_vec()))
        .await?;
    assert_eq!(content.open_block(note, &sealed).await?.to_vec(), bytes);
    assert!(
        content
            .open_block(Block { id: id(6), ..note }, &sealed)
            .await
            .is_err()
    );

    let revision = Revision {
        entry_id: id(11),
        revision: 42,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::Block(note.id)),
    };
    let fields = Metadata {
        path: "메모.md".into(),
        content_key_version: Some(version),
        length: Some(bytes.len() as u64),
        sha256: Some(note.sha256),
    };
    let wire = metadata.seal_revision(revision, &fields).await?;
    let env = EncryptedRevision::parse(&wire).unwrap();
    assert_eq!(metadata.open_revision(revision, &env).await?, fields);
    let changed = Revision {
        content_ref: Some(ContentRef::Manifest(note.id)),
        ..revision
    };
    assert!(metadata.open_revision(changed, &env).await.is_err());
    assert!(content.open_revision(revision, &env).await.is_err());

    let repeated = block(1, &vec![0; MAX_BLOCK]);
    let file = FileDigest::of(&vec![0; 2 * MAX_BLOCK]);
    let root = Manifest::new(version, file, 2, Members::Blocks(vec![repeated; 2])).unwrap();
    let manifest = content.seal_manifest(id(4), &root).await?;
    assert_eq!(
        content
            .open_manifest(id(4), file, &manifest)
            .await?
            .manifest(),
        &root
    );

    let page = Page::new(vec![repeated; PAGE_SIZE]).unwrap();
    let encrypted = content.seal_page(id(5), &page).await?;
    let paged = Manifest::new(
        version,
        FileDigest {
            length: page.length(),
            sha256: [0; 32],
        },
        PAGE_SIZE as u32,
        Members::Pages(vec![page.descriptor(id(5), 0, 0)]),
    )
    .unwrap();
    let paged_wire = content.seal_manifest(id(7), &paged).await?;
    let paged = content
        .open_manifest(id(7), paged.file(), &paged_wire)
        .await?;
    assert_eq!(content.open_page(&paged, 0, &encrypted).await?, page);
    // Placement is authenticated by the root, so the exact same bytes
    // also open at the second position without another encryption.
    let moved = Manifest::new(
        version,
        FileDigest {
            length: page.length() * 2,
            sha256: [5; 32],
        },
        (2 * PAGE_SIZE) as u32,
        Members::Pages(vec![
            page.descriptor(id(6), 0, 0),
            page.descriptor(id(5), PAGE_SIZE as u64, page.length()),
        ]),
    )
    .unwrap();
    let moved_wire = content.seal_manifest(id(8), &moved).await?;
    let moved = content
        .open_manifest(id(8), moved.file(), &moved_wire)
        .await?;
    assert!(content.open_page(&moved, 0, &encrypted).await.is_err());
    assert_eq!(content.open_page(&moved, 1, &encrypted).await?, page);
    Ok(json!({
        "empty": STANDARD.encode(empty_bytes.to_vec()),
        "block": STANDARD.encode(sealed.to_vec()),
        "revision": wire,
        "manifest": STANDARD.encode(manifest.to_vec()),
        "pagedManifest": STANDARD.encode(paged_wire.to_vec()),
        "movedManifest": STANDARD.encode(moved_wire.to_vec()),
        "pageDigest": hex(&page.digest()),
        "pageCipherDigest": hex(&FileDigest::of(&encrypted.to_vec()).sha256)
    }))
}
