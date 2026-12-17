use super::*;
use crate::{
    local_fixture::{Log, row},
    test_support::run_immediate as run,
};
use serde_json::json;
use sync_content::ContentRef;
use v2::{Content, reusable_reference};

#[test]
fn only_the_latest_live_identity_can_be_kept_on_edit() {
    let base = row("base", "a.md", Some(1));
    let local = Row {
        blob_id: Some("pending".into()),
        hash: Some("edited".into()),
        ..base.clone()
    };
    assert_eq!(
        reusable_reference(None, Some(&base), "same"),
        Some(ContentRef::WholeV2("blob-base"))
    );
    assert_eq!(
        reusable_reference(Some(&local), Some(&base), "edited"),
        Some(ContentRef::WholeV2("pending"))
    );
    assert_eq!(reusable_reference(Some(&local), Some(&base), "same"), None);
    for stale in [
        Row {
            deleted: true,
            ..base.clone()
        },
        Row {
            blob_id: None,
            ..base.clone()
        },
        Row {
            blob_id: Some(String::new()),
            ..base.clone()
        },
        Row {
            hash: None,
            ..base.clone()
        },
    ] {
        assert_eq!(reusable_reference(Some(&stale), Some(&base), "same"), None);
    }
}

#[test]
fn resolving_a_delete_or_rename_does_not_require_an_allocator() {
    let base = row("e", "a.md", Some(7));
    let unavailable = || Err("cannot allocate");
    let edit = Edit::Upsert {
        local_path: "renamed.md",
        hash: "same",
        previous: None,
        stat: None,
    };
    assert!(matches!(
        edit.resolve_content(Some(&base), unavailable),
        Ok(Content::Upsert(plan)) if plan.blob_id() == "blob-e"
    ));
    assert!(matches!(
        Edit::Delete.resolve_content(Some(&base), unavailable),
        Ok(Content::Delete)
    ));
    assert!(matches!(
        edit.resolve_content(None, unavailable),
        Err("cannot allocate")
    ));
}

#[test]
fn new_bytes_are_bound_to_the_final_reference_and_remote_spelling_before_persistence() {
    let io = Log::default();
    let base = row("e", "NOTE.md", Some(7));
    let edit = Edit::Upsert {
        local_path: "note.md",
        hash: "edited",
        previous: None,
        stat: Some(Stat {
            mtime: 15.,
            size: 6.,
        }),
    };
    let prepared = run(EditIntent {
        entry_id: "e",
        remote_path: "NOTE.md",
        base: Some(&base),
        edit,
    }
    .prepare(&io, Some(true)))
    .unwrap();
    assert_eq!(
        io.seals.borrow().as_slice(),
        [json!(["NOTE.md", "edited", {
            "entryId": "e", "revision": 8, "op": "upsert", "blobId": "id-1"
        }])]
    );
    assert_eq!(
        serde_json::to_value(Update::from(prepared)).unwrap(),
        json!({
            "entryId":"e", "requireBaseBlob":true,
            "local": {
                "entryId":"e", "path":"note.md", "deleted":false, "blobId":"id-1", "hash":"edited",
                "updatedAt":100., "localMtime":15., "localSize":6.
            },
            "dirty": {
                "entryId":"e", "op":"upsert", "baseRevision":7, "blobId":"id-1", "hash":"edited",
                "encryptedMetadata":"sealed", "mutationId":"id-2", "baseBlobId":"blob-e",
                "baseHash":"same", "createdAt":100.
            }
        })
    );
}

#[test]
fn deletes_seal_the_next_revision_without_carrying_forward_file_content() {
    let io = Log::default();
    let base = row("e", "gone.md", Some(2));
    let prepared = run(EditIntent {
        entry_id: "e",
        remote_path: "gone.md",
        base: Some(&base),
        edit: Edit::Delete,
    }
    .prepare(&io, None))
    .unwrap();
    assert_eq!(
        io.seals.borrow().as_slice(),
        [json!(["gone.md", null, {
            "entryId": "e", "revision": 3, "op": "delete", "blobId": null
        }])]
    );
    assert_eq!(prepared.dirty.mutation_id, "id-1");
    assert!(prepared.local.deleted);
    assert_eq!(prepared.local.path, None);
    assert_eq!(prepared.local.blob_id, None);
    assert_eq!(prepared.local.hash, None);
    assert_eq!(prepared.dirty.pending.blob_id, None);
    assert_eq!(prepared.dirty.pending.hash, None);
    assert_eq!(prepared.dirty.base_blob_id.as_deref(), Some("blob-e"));
}

#[test]
fn resolution_never_yields_a_prepared_change_if_metadata_cannot_be_sealed() {
    let io = Log::default();
    let base = row("e", "a", Some(u64::MAX));
    assert!(
        run(EditIntent {
            entry_id: "e",
            remote_path: "a",
            base: Some(&base),
            edit: Edit::Delete
        }
        .prepare(&io, None))
        .is_err()
    );
    io.fail.set(true);
    let edit = Edit::Upsert {
        local_path: "a",
        hash: "new",
        previous: None,
        stat: None,
    };
    assert!(matches!(
        run(EditIntent {
            entry_id: "e",
            remote_path: "a",
            base: None,
            edit
        }
        .prepare(&io, None)),
        Err("locked")
    ));
    assert!(io.seals.borrow().is_empty());
}

#[test]
fn fresh_content_binds_the_journal_reference_and_checks_revision_before_encrypting() {
    let io = Log::default();
    let plan = ContentPlan::fresh("merged", || io.uuid()).unwrap();
    let staged_id = plan.blob_id().to_owned();
    let base = crate::MAX_SAFE_INTEGER - 1;
    let sealed = run(
        plan.seal_with("entry", base, Log::invalid, async |hash, context| {
            assert_eq!(hash, "merged");
            assert_eq!(context.blob_id, Some(staged_id.as_str()));
            assert_eq!(context.entry_id, "entry");
            assert_eq!(context.op, Operation::Upsert);
            assert_eq!(context.revision, crate::MAX_SAFE_INTEGER);
            Ok("journal".to_owned())
        }),
    )
    .unwrap();
    assert_eq!(sealed.blob_id, staged_id);
    assert_eq!(sealed.hash, "merged");
    assert_eq!(sealed.encrypted_metadata, "journal");

    for base_revision in [crate::MAX_SAFE_INTEGER, u64::MAX] {
        let plan = ContentPlan::fresh("new", || io.uuid()).unwrap();
        assert!(run(plan.seal(&io, "entry", "a", base_revision)).is_err());
        let base = row("entry", "a", Some(base_revision));
        assert!(
            run(EditIntent {
                entry_id: "entry",
                remote_path: "a",
                base: Some(&base),
                edit: Edit::Delete
            }
            .prepare(&io, None))
            .is_err()
        );
    }
    assert!(io.seals.borrow().is_empty());
}

#[test]
fn file_bytes_stored_objects_and_revision_snapshots_have_distinct_identities() {
    let id = "00000000-0000-4000-8000-000000000001".parse().unwrap();
    let other = "00000000-0000-4000-8000-000000000002".parse().unwrap();
    let make = |reference, content_key, metadata_key| Row {
        v3: Some(Box::new(RevisionInfo {
            metadata_key_version: std::num::NonZeroU32::new(metadata_key).unwrap(),
            content_ref: Some(reference),
            content_key_version: std::num::NonZeroU32::new(content_key),
            length: Some(2 << 20),
        })),
        blob_id: None,
        hash: Some("ab".repeat(32)),
        ..row("entry", "note.md", Some(7))
    };
    let original = make(ContentRef::Block(id), 2, 3);
    let hash = original.hash.as_deref().unwrap();
    let rotated = make(ContentRef::Block(id), 2, 4);
    assert!(original.same_replica(&rotated));
    assert_ne!(original.snapshot(), rotated.snapshot());
    let local = Row {
        revision: None,
        path: Some("NOTE.md".into()),
        ..original.clone()
    };
    assert!(original.same_replica(&local));
    assert!(local.snapshot().is_none());
    let mut truncated = original.clone();
    truncated.v3.as_mut().unwrap().length = Some(33);
    for different in [
        truncated,
        make(ContentRef::Manifest(id), 2, 3),
        make(ContentRef::WholeV2(id), 2, 3),
        make(ContentRef::Block(other), 2, 3),
        make(ContentRef::Block(id), 5, 3),
        Row {
            v3: None,
            blob_id: Some(id.to_string()),
            ..original.clone()
        },
    ] {
        assert!(different.matches_hash(hash));
        assert!(!original.same_replica(&different));
        assert_ne!(original.snapshot(), different.snapshot());
    }
    let mut incomplete = original.clone();
    incomplete.v3.as_mut().unwrap().length = None;
    assert!(!incomplete.same_replica(&incomplete));
    let mut no_hash = original.clone();
    no_hash.hash = None;
    assert!(!no_hash.same_replica(&no_hash));
    // A migrated v2 reference may have neither a digest nor a known length.
    let mut legacy = make(ContentRef::WholeV2(id), 2, 3);
    legacy.hash = None;
    legacy.v3.as_mut().unwrap().length = None;
    assert!(legacy.same_replica(&legacy.clone()));
    assert!(legacy.legacy_identity().is_none());
    assert_eq!(reusable_reference(Some(&original), None, hash), None);
}

#[test]
fn tombstones_and_incomplete_legacy_rows_cannot_prove_a_live_file() {
    let mut file = row("note", "note.md", Some(5));
    let mut deleted = file.clone();
    deleted.deleted = true;
    assert!(!deleted.matches_hash("same"));
    assert!(!deleted.same_replica(&file));
    assert!(deleted.legacy_identity().is_none());
    file.hash = Some(String::new());
    assert!(!file.matches_hash(""));
    assert!(file.legacy_identity().is_none());
    file.hash = None;
    assert!(file.same_replica(&file.clone()));
    assert!(file.legacy_identity().is_none());
}

#[test]
fn an_offline_intent_can_capture_v3_state_but_the_legacy_writer_cannot_reseal_it() {
    let io = Log::default();
    let mut row = row("entry", "note.md", Some(5));
    row.v3 = Some(Box::new(RevisionInfo {
        metadata_key_version: std::num::NonZeroU32::new(1).unwrap(),
        content_ref: None,
        content_key_version: None,
        length: None,
    }));
    row.deleted = true;
    row.blob_id = None;
    row.hash = None;
    for (base, previous) in [(Some(&row), None), (None, Some(&row))] {
        let intent = EditIntent {
            entry_id: "entry",
            remote_path: "note.md",
            base,
            edit: Edit::Upsert {
                local_path: "NOTE.md",
                hash: "offline",
                previous,
                stat: None,
            },
        };
        assert!(run(intent.prepare(&io, None)).is_err());
    }
    assert!(io.seals.borrow().is_empty());
    assert_eq!(io.uuid().unwrap(), "id-1");
}
