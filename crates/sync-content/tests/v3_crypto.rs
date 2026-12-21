#![cfg(not(target_arch = "wasm32"))]

use futures_util::FutureExt;
use sync_content::{
    ContentRef, Operation,
    crypto::{Cipher, Error},
    v3::{
        Block, EncryptedRevision, FileDigest, Id, KeyVersion, MAX_BLOCK, MIN_BLOCK, Manifest,
        Members, Metadata, Page, Revision,
    },
};
use sync_platform::native_crypto::NativeCrypto;
use zeroize::Zeroizing;

fn run<F: Future>(f: F) -> F::Output {
    f.now_or_never().unwrap()
}
fn id(n: u8) -> Id {
    format!("00000000-0000-4000-8000-{n:012x}").parse().unwrap()
}
fn version(n: u32) -> KeyVersion {
    KeyVersion::new(n).unwrap()
}
fn cipher() -> Cipher<NativeCrypto> {
    Cipher::new(NativeCrypto, Zeroizing::new(vec![9; 32]))
}

#[test]
fn rejects_malformed_or_ambiguous_ids_and_envelopes() {
    for text in [
        "00000000-0000-4000-8000-00000000000A",
        "00000000-0000-0000-8000-000000000001",
        "00000000-0000-4000-4000-000000000001",
        "00000000000040008000000000000001",
        "not-an-id",
    ] {
        assert!(text.parse::<Id>().is_err(), "{text}");
    }
    for reference in [
        ContentRef::Block(id(1)),
        ContentRef::Manifest(id(2)),
        ContentRef::WholeV2(id(3)),
    ] {
        let json = serde_json::to_value(reference).unwrap();
        assert_eq!(json["rootKind"], reference.root_kind());
        assert_eq!(json["rootId"], reference.root_id().to_string());
        assert_eq!(
            serde_json::from_value::<ContentRef<Id>>(json).unwrap(),
            reference
        );
    }
    for shape in [
        serde_json::json!(["block", id(1)]),
        serde_json::json!({"rootKind":"whole","rootId":id(1),"blobId":id(1)}),
        serde_json::json!({"rootKind":"unknown","rootId":id(1)}),
    ] {
        assert!(serde_json::from_value::<ContentRef<Id>>(shape).is_err());
    }
    let env = r#"{"version":2,"keyVersion":9,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="}"#;
    assert_eq!(
        EncryptedRevision::parse(env).unwrap().key_version(),
        version(9)
    );
    for bad in [
        r#"[2,9,"AAAAAAAAAAAAAAAA","AAAAAAAAAAAAAAAAAAAAAA=="]"#.to_owned(),
        env.replace(":9", ":0"),
        env.replace(":2", ":1"),
        env.replace(":2", ":3"),
        env.replace(":9", ":4294967296"),
        env.replace(":9", ":9,\"keyVersion\":8"),
        env.replace("==", "**"),
        env.replace("AAAA", "AAA"),
        env.replace(":9", ":9,\"other\":0"),
        format!("{}{}", env, " ".repeat(8192)),
    ] {
        assert!(EncryptedRevision::parse(&bad).is_err());
    }
}

#[test]
fn revision_authenticates_context_and_keeps_unknown_legacy_fields() {
    let cipher = cipher();
    let metadata = cipher.v3(id(1), version(3));
    let revision = Revision {
        entry_id: id(2),
        revision: 42,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::WholeV2(id(3))),
    };
    let fields = Metadata {
        path: "restored.md".into(),
        content_key_version: Some(version(2)),
        length: None,
        sha256: None,
    };
    for path in [" ", "\u{feff}", "\t\n"] {
        let blank = Metadata {
            path: path.into(),
            ..fields.clone()
        };
        assert!(run(metadata.seal_revision(revision, &blank)).is_err());
    }
    let named = Metadata {
        path: "\u{85}".into(),
        ..fields.clone()
    };
    let wire = run(metadata.seal_revision(revision, &named)).unwrap();
    let envelope = EncryptedRevision::parse(&wire).unwrap();
    assert_eq!(
        run(metadata.open_revision(revision, &envelope)).unwrap(),
        named
    );
    let wire = run(metadata.seal_revision(revision, &fields)).unwrap();
    let env = EncryptedRevision::parse(&wire).unwrap();
    assert_eq!(run(metadata.open_revision(revision, &env)).unwrap(), fields);
    for changed in [
        Revision {
            entry_id: id(4),
            ..revision
        },
        Revision {
            revision: 43,
            ..revision
        },
        Revision {
            content_ref: Some(ContentRef::Block(id(3))),
            ..revision
        },
        Revision {
            content_ref: Some(ContentRef::WholeV2(id(4))),
            ..revision
        },
        Revision {
            op: Operation::Delete,
            content_ref: None,
            ..revision
        },
    ] {
        assert!(run(metadata.open_revision(changed, &env)).is_err());
    }
    assert!(run(cipher.v3(id(2), version(3)).open_revision(revision, &env)).is_err());
    let altered =
        EncryptedRevision::parse(&wire.replace("\"keyVersion\":3", "\"keyVersion\":4")).unwrap();
    assert!(
        run(cipher
            .v3(id(1), version(4))
            .open_revision(revision, &altered))
        .is_err()
    );
    let tombstone = Revision {
        op: Operation::Delete,
        content_ref: None,
        ..revision
    };
    let deleted = Metadata {
        content_key_version: None,
        ..fields.clone()
    };
    let env = EncryptedRevision::parse(&run(metadata.seal_revision(tombstone, &deleted)).unwrap())
        .unwrap();
    assert_eq!(
        run(metadata.open_revision(tombstone, &env)).unwrap(),
        deleted
    );
    assert!(run(metadata.seal_revision(tombstone, &fields)).is_err());
    assert!(run(metadata.seal_revision(revision, &deleted)).is_err());
    for r in [
        Revision {
            revision: 0,
            ..revision
        },
        Revision {
            revision: 1 << 53,
            ..revision
        },
        Revision {
            content_ref: None,
            ..revision
        },
        Revision {
            op: Operation::Delete,
            ..revision
        },
        Revision {
            content_ref: Some(ContentRef::Block(id(3))),
            ..revision
        },
        Revision {
            content_ref: Some(ContentRef::Manifest(id(3))),
            ..revision
        },
    ] {
        assert!(run(metadata.seal_revision(r, &fields)).is_err());
    }
    for path in ["".into(), "\0".into(), " ".into(), "x".repeat(6500)] {
        assert!(
            run(metadata.seal_revision(
                revision,
                &Metadata {
                    path,
                    ..fields.clone()
                }
            ))
            .is_err()
        );
    }
}

#[test]
fn only_an_authenticated_matching_block_can_be_installed() {
    let cipher = cipher();
    let content = cipher.v3(id(1), version(2));
    let bytes = b"block payload".to_vec();
    let block = Block {
        id: id(2),
        length: bytes.len() as u32,
        sha256: FileDigest::of(&bytes).sha256,
    };
    let sealed = run(content.seal_block(block, &bytes)).unwrap();
    let other = Block {
        sha256: [9; 32],
        ..block
    };
    let seal_error = run(content.seal_block(other, &bytes)).unwrap_err();
    let open_error = run(content.open_block(other, &sealed)).unwrap_err();
    assert!(matches!(seal_error, Error::Format(e) if e == "Upload source changed"));
    assert!(matches!(open_error, Error::Format(e) if e == "Wrong block digest"));
    for i in 0..sealed.len() {
        let mut altered = sealed.clone();
        altered[i] ^= 1;
        assert!(run(content.open_block(block, &altered)).is_err());
        altered.truncate(i);
        assert!(run(content.open_block(block, &altered)).is_err());
    }
    assert!(run(cipher.v3(id(2), version(2)).open_block(block, &sealed)).is_err());
    assert!(run(cipher.v3(id(1), version(1)).open_block(block, &sealed)).is_err());
    let oversized = Block {
        length: u32::MAX,
        ..block
    };
    assert!(run(content.open_block(oversized, &sealed)).is_err());
    assert!(run(content.seal_block(oversized, &bytes)).is_err());
    let max = vec![0; MAX_BLOCK];
    let record = Block {
        id: id(3),
        length: MAX_BLOCK as u32,
        sha256: FileDigest::of(&max).sha256,
    };
    let envelope = run(content.seal_block(record, &max)).unwrap();
    assert_eq!(run(content.open_block(record, &envelope)).unwrap(), max);
}

#[test]
fn rejects_wrong_manifest_revision_role_key_or_page_placement() {
    let cipher = cipher();
    let key = version(3);
    let content = cipher.v3(id(1), key);
    let block = Block {
        id: id(2),
        length: MIN_BLOCK as u32,
        sha256: [8; 32],
    };
    let page = Page::new(vec![block; 257]).unwrap();
    assert!(run(content.seal_page(block.id, &page)).is_err());
    let descriptor = page.descriptor(id(3), 0, 0);
    let file = FileDigest {
        length: page.length(),
        sha256: [7; 32],
    };
    let root = Manifest::new(key, file, 257, Members::Pages(vec![descriptor])).unwrap();
    let env = run(content.seal_manifest(id(4), &root)).unwrap();
    let encrypted = run(content.seal_page(id(3), &page)).unwrap();
    let opened = run(content.open_manifest(id(4), file, &env)).unwrap();
    assert_eq!(
        run(content.open_page(&opened, 0, &encrypted)).unwrap(),
        page
    );
    assert!(run(content.open_page(&opened, 0, &env)).is_err());
    assert!(run(content.open_page(&opened, 1, &encrypted)).is_err());
    assert!(
        run(content.open_manifest(
            id(4),
            FileDigest {
                sha256: [0; 32],
                ..file
            },
            &env
        ))
        .is_err()
    );
    assert!(run(content.open_manifest(id(5), file, &env)).is_err());
    assert!(run(content.seal_manifest(id(3), &root)).is_err());
    assert!(run(cipher.v3(id(1), version(2)).seal_manifest(id(4), &root)).is_err());
    let mut wrong = descriptor;
    wrong.digest[31] ^= 1;
    let changed = Manifest::new(key, file, 257, Members::Pages(vec![wrong])).unwrap();
    let sealed = run(content.seal_manifest(id(6), &changed)).unwrap();
    let changed = run(content.open_manifest(id(6), file, &sealed)).unwrap();
    assert!(run(content.open_page(&changed, 0, &encrypted)).is_err());

    // The root only contains the page descriptor. The indirect collision
    // is observable when its authenticated page is opened.
    let recursive = run(content.seal_manifest(block.id, &root)).unwrap();
    let opened = run(content.open_manifest(block.id, file, &recursive)).unwrap();
    assert!(run(content.open_page(&opened, 0, &encrypted)).is_err());
}
