use super::*;
use crate::mutation::Writer as _;

#[test]
fn whole_roots_authenticate_before_install_and_replay_without_downloading() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let entry = id(2).to_string();
    let root = id(5).to_string();
    let plain = b"original content".to_vec();
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root)).unwrap();
    let hash = digest(&FileDigest::of(&plain).sha256);
    let envelope = block_on(reader.cipher().encrypt_metadata(
        &mutation::Metadata {
            path: PATH.into(),
            hash: Some(hash.clone()),
        },
        &mutation::Context {
            entry_id: &entry,
            op: Operation::Upsert,
            revision: 1,
            blob_id: Some(&root),
        },
    ))
    .unwrap();
    let page = json!({"targetCursor":33,"hasMore":false,"entries":[{
        "entryId":entry,"updatedSeq":33,"updatedAt":8,"deleted":false,"revision":1,"encryptedMetadata":envelope,
        "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":sealed.len()
    }]});
    for body in [sealed[..sealed.len() - 1].to_vec(), {
        let mut damaged = sealed.clone();
        *damaged.last_mut().unwrap() ^= 1;
        damaged
    }] {
        server.body.replace(body);
        server.pages.borrow_mut().push_back(page.clone());
        assert!(block_on(reader.queue().pull(None)).is_err());
        assert!(reader.writer().files.borrow().is_empty());
        assert!(reader.0.tables.get(&entry).is_none());
        assert_eq!(reader.0.cursor.get(), 0);
        assert_eq!(reader.budget().usage().reserved, 0.);
    }
    server.body.replace(sealed);
    for _ in 0..2 {
        reader.0.cursor.set(0);
        server.pages.borrow_mut().push_back(page.clone());
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.0.cursor.get(), 33);
        assert_eq!(reader.received(), plain);
        assert_eq!(reader.state().base.hash.as_ref(), Some(&hash));
        assert_eq!(server.gets.get(), 3);
    }
}

#[test]
fn retained_whole_is_verified_before_consumers_and_never_installed() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let entry = id(2);
    let root = id(5);
    let plain = vec![21; 80_000];
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root.to_string())).unwrap();
    let file = FileDigest::of(&plain);
    let revision = Revision {
        entry_id: entry,
        revision: 7,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::WholeV2(root)),
    };
    let history = |rev: u64, hash| {
        let encrypted = block_on(Local(&reader).seal_draft(
            revision,
            &Metadata {
                path: PATH.to_owned(),
                content_key_version: Some(KeyVersion::MIN),
                length: Some(file.length),
                sha256: hash,
            },
        ))
        .unwrap();
        serde_json::from_value::<RetainedVersion>(json!({
            "sourceRevision":rev, "op":"upsert", "encryptedMetadata":encrypted,
            "contentRef":{"rootId":root,"rootKind":"whole"}, "rootCipherBytes":sealed.len(), "capturedAt":10
        })).unwrap()
    };
    let read = |version, output: &mut Vec<u8>| {
        block_on(reader.blocks().read_retained_whole(entry, version, |part| {
            output.extend_from_slice(part);
            Ok(())
        }))
    };
    let mut output = Vec::new();
    server.body.replace(sealed.clone());
    assert!(read(history(8, None), &mut output).is_err());
    assert_eq!(server.gets.get(), 0);
    assert!(read(history(7, Some([0; 32])), &mut output).is_err());
    *server.body.borrow_mut().last_mut().unwrap() ^= 1;
    assert!(read(history(7, None), &mut output).is_err());
    assert!(output.is_empty());
    server.body.replace(sealed.clone());
    assert_eq!(
        read(history(7, Some(file.sha256)), &mut output).unwrap(),
        file
    );
    assert_eq!(output, plain);
    assert_eq!(
        *server.last_get.borrow(),
        format!(
            "/v1/sync/roots/{root}/objects/{root}?entryId={entry}&revision=7&maxBytes={}",
            sealed.len()
        )
    );
    assert!(reader.writer().files.borrow().is_empty());
    assert!(reader.0.tables.get(&entry.to_string()).is_none());
    assert_eq!(reader.0.cursor.get(), 0);
    assert_eq!(reader.budget().usage().reserved, 0.);
}

#[test]
fn whole_without_digest_recovers_a_verified_copy_after_interruption() {
    let server = Rc::default();
    let reader = Client::new(&server);
    let root = id(3);
    let entry = id(2);
    let plain = b"saved before the crash".to_vec();
    let sealed = block_on(reader.cipher().encrypt_blob(&plain, &root.to_string())).unwrap();
    let revision = Revision {
        entry_id: entry,
        revision: 4,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::WholeV2(root)),
    };
    let encrypted = block_on(Local(&reader).seal_draft(
        revision,
        &Metadata {
            path: PATH.to_owned(),
            content_key_version: Some(KeyVersion::MIN),
            length: None,
            sha256: None,
        },
    ))
    .unwrap();
    let mut page = json!({"targetCursor":9,"hasMore":false,"entries":[{
        "entryId":entry,"updatedSeq":9,"updatedAt":8,"deleted":false,"revision":4,"encryptedMetadata":encrypted,
        "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":null
    }]});
    server.pages.borrow_mut().push_back(page.clone());
    block_on(reader.queue().pull(None)).unwrap();
    assert_eq!(reader.0.cursor.get(), 8);
    assert_eq!(server.gets.get(), 0);
    page["entries"][0]["rootCipherBytes"] = json!(sealed.len());
    server.body.replace(sealed);
    server.pages.borrow_mut().push_back(page.clone());
    block_on(reader.queue().pull(None)).unwrap();
    let installed = reader.state();
    assert_eq!(
        installed.base.hash,
        Some(digest(&FileDigest::of(&plain).sha256))
    );
    let mut journal = store::Record::empty(entry.to_string()).state();
    journal.remote = installed.remote.clone();
    block_on(
        reader
            .blocks()
            .persist(Some(installed.clone()), journal.into()),
    )
    .unwrap();
    for _ in 0..2 {
        reader.0.cursor.set(0);
        server.pages.borrow_mut().push_back(page.clone());
        block_on(reader.queue().pull(None)).unwrap();
        assert_eq!(reader.state(), installed);
        assert_eq!(reader.0.cursor.get(), 9);
        assert_eq!(server.gets.get(), 1);
    }
}

#[test]
fn failed_whole_read_cannot_hide_a_newer_revision_over_a_v2_base() {
    for snapshot in [false, true] {
        let server = Rc::default();
        let reader = Client::new(&server);
        reader.writer().compare_bytes.set(true);
        if snapshot {
            reader.0.upload_limit.set(8 << 20);
        }
        let entry = id(2).to_string();
        let previous = id(4).to_string();
        let old = b"installed by a v2 client";
        let mut initial = installed(RemoteRow {
            entry_id: entry.clone(),
            path: Some(PATH.into()),
            revision: 1,
            v3: None,
            blob_id: Some(previous.clone()),
            deleted: false,
            updated_at: 1.,
            hash: Some(digest(&FileDigest::of(old).sha256)),
        });
        initial.base.blob_id = Some(previous);
        reader.write(old);
        block_on(reader.blocks().persist(None, initial)).unwrap();
        let before = reader.state();
        for revision in [2, 3] {
            let root = id(5 + revision as u32).to_string();
            let plain = vec![revision as u8; 5];
            let mut sealed = block_on(reader.cipher().encrypt_blob(&plain, &root)).unwrap();
            let envelope = block_on(reader.cipher().encrypt_metadata(
                &mutation::Metadata {
                    path: PATH.into(),
                    hash: Some(digest(&FileDigest::of(&plain).sha256)),
                },
                &mutation::Context {
                    entry_id: &entry,
                    revision,
                    op: Operation::Upsert,
                    blob_id: Some(&root),
                },
            ))
            .unwrap();
            server.pages.borrow_mut().push_back(json!({"targetCursor":revision,"hasMore":false,"entries":[{
                "entryId":entry,"updatedSeq":revision,"updatedAt":8,"deleted":false,"revision":revision,"encryptedMetadata":envelope,
                "contentRef":{"rootId":root,"rootKind":"whole"},"rootCipherBytes":sealed.len()
            }]}));
            if revision == 2 {
                *sealed.last_mut().unwrap() ^= 1;
            }
            server.body.replace(sealed);
            let result = block_on(reader.queue().pull(None));
            if revision == 2 {
                assert!(result.is_err());
                assert_eq!(reader.state(), before);
                assert_eq!(reader.received(), old);
            } else {
                result.unwrap();
                assert_eq!(reader.0.cursor.get(), 3);
                assert_eq!(reader.received(), plain);
            }
        }
    }
}
