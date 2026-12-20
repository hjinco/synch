use crate::{RevisionInfo, Row, Stat};
use sync_content::ContentRef;

#[test]
fn a_legacy_edit_binds_both_blob_ids_even_when_hashes_match() {
    let mut record = crate::Record::empty("entry".into());
    record.set_pending(&serde_json::from_value(crate::fixture::mutation("entry")).unwrap());
    let pending = record.pending().unwrap();
    let mut base = record.base();
    let mut local = Row {
        entry_id: record.entry_id,
        path: Some("renamed.md".into()),
        blob_id: pending.blob_id.clone(),
        hash: pending.hash.clone(),
        ..Default::default()
    };
    assert!(pending.matches_source(&local, &base));
    assert!(!pending.matches_v3_edit(&local, &base));
    local.blob_id = Some("other".into());
    assert!(!pending.matches_source(&local, &base));
    local.blob_id = pending.blob_id.clone();
    base.blob_id = None;
    assert!(!pending.matches_source(&local, &base));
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
        entry_id: "entry".into(),
        path: Some("note.md".into()),
        revision: Some(7),
        hash: Some("ab".repeat(32)),
        ..Default::default()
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
}

#[test]
fn tombstones_and_incomplete_legacy_rows_cannot_prove_a_live_file() {
    let mut file = Row {
        entry_id: "note".into(),
        path: Some("note.md".into()),
        revision: Some(5),
        blob_id: Some("blob-note".into()),
        hash: Some("same".into()),
        ..Default::default()
    };
    assert!(file.legacy_identity().is_some());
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
fn cached_hash_requires_the_live_path_and_both_exact_stat_fields() {
    let stat = Stat {
        mtime: 1_700_000_000_000.25,
        size: 5.0,
    };
    let mut row = Row {
        path: Some("note.md".into()),
        hash: Some("hash".into()),
        local_mtime: Some(stat.mtime),
        local_size: Some(stat.size),
        ..Default::default()
    };
    assert_eq!(row.live_path(), Some("note.md"));
    assert_eq!(row.cached_hash("note.md", stat), Some("hash"));
    assert_eq!(row.cached_hash("Note.md", stat), None);
    assert_eq!(
        row.cached_hash(
            "note.md",
            Stat {
                mtime: stat.mtime + 0.25,
                ..stat
            }
        ),
        None
    );
    assert_eq!(row.cached_hash("note.md", Stat { size: 6.0, ..stat }), None);
    row.deleted = true;
    assert_eq!(row.live_path(), None);
    assert_eq!(row.cached_hash("note.md", stat), None);
    row.deleted = false;
    row.hash = Some(String::new());
    assert_eq!(row.cached_hash("note.md", stat), None);
    row.path = Some(String::new());
    assert_eq!(row.live_path(), None);
}
