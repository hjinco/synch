use super::*;
use sync_core::{Policy, planner::state::Publication};
use sync_vault_store::Record;

fn id(number: u8) -> Id {
    format!("00000000-0000-4000-8000-{number:012}")
        .parse()
        .unwrap()
}

fn head() -> RemoteRow {
    let mut record = Record::empty(id(1).to_string());
    record.remote_known = true;
    record.remote_deleted = false;
    record.remote_path = Some("file.md".into());
    record.remote_hash = Some("ab".repeat(32));
    record.remote_revision = 4;
    record.remote().unwrap()
}

#[test]
fn accepted_bytes_and_a_later_save_have_different_continuations() {
    let row = head();
    let hash = [0xab; 32];
    assert_eq!(after_install(id(1), &row, hash), Ok(FollowUp::Settled));
    assert_eq!(after_install(id(1), &row, [0xcd; 32]), Ok(FollowUp::Edit));
    let mut tombstone = row.clone();
    tombstone.deleted = true;
    tombstone.hash = None;
    assert_eq!(after_install(id(1), &tombstone, hash), Ok(FollowUp::Create));

    let mut last = row;
    last.revision = sync_core::MAX_REVISION;
    assert_eq!(after_install(id(1), &last, hash), Ok(FollowUp::Settled));
    assert!(after_install(id(1), &last, [0xcd; 32]).is_err());
    last.revision += 1;
    assert!(after_install(id(1), &last, hash).is_err());
}

#[test]
fn a_missing_digest_or_identity_mismatch_cannot_settle_a_live_file() {
    let mut row = head();
    let hash = [0xab; 32];
    assert!(after_install(id(2), &row, hash).is_err());
    row.hash = Some("truncated".into());
    assert!(after_install(id(1), &row, hash).is_err());
    row.hash = None;
    assert!(after_install(id(1), &row, hash).is_err());
}

#[test]
fn reopening_preserves_the_authoritative_spelling_and_network_byte_order() {
    let before = head();
    let after: RemoteRow = serde_json::from_slice(&serde_json::to_vec(&before).unwrap()).unwrap();
    let first = remote_head(&before).unwrap();
    assert_eq!(first, remote_head(&after).unwrap());
    assert_ne!(first.content.unwrap().path, path_id("File.md"));
    assert_eq!(
        entry_id(id(1)),
        EntryId(0x00000000_0000_4000_8000_000000000001)
    );
}

fn indexed() -> Record {
    let remote = head();
    Record {
        base_revision: remote.revision,
        base_path: remote.path.clone(),
        base_hash: remote.hash.clone(),
        base_deleted: false,
        local_known: true,
        local_deleted: false,
        local_hash: remote.hash.clone(),
        local_path: remote.path.clone(),
        remote_known: true,
        remote_revision: remote.revision,
        remote_deleted: false,
        remote_path: remote.path,
        remote_hash: remote.hash,
        ..Record::empty(remote.entry_id)
    }
}

#[test]
fn unknown_released_and_unverified_rows_are_not_tombstones() {
    use sync_core::planner::state::Image;
    let read = |record: &Record| {
        let s = record.state();
        state::view(&s, s.remote.as_ref()).unwrap()
    };
    let mut row = indexed();
    let policy = Policy::default();
    let view = read(&row);
    let observation = view.observation(policy).unwrap();
    assert_eq!(observation.base, observation.remote);
    assert_eq!(observation.local, observation.base.content);
    row.local_known = false;
    assert_eq!(read(&row).local, None);
    assert!(read(&row).observation(policy).is_err());
    row.local_known = true;
    row.local_hash = None;
    assert_eq!(
        read(&row).local,
        Some(Image::Unverified {
            path: Some(path_id("file.md")),
            digest: None,
        })
    );
    assert!(read(&row).observation(policy).is_err());
    row.local_deleted = true;
    row.local_path = None;
    assert_eq!(read(&row).observation(policy).unwrap().local, None);
    row.remote_path = None;
    assert!(matches!(
        read(&row).remote.unwrap().image,
        Image::Unverified {
            path: None,
            digest: Some(_),
        }
    ));
    assert!(read(&row).observation(policy).is_err());
    row.remote_known = false;
    assert!(read(&row).observation(policy).is_err());
}

#[test]
fn restored_records_keep_private_markers_and_opaque_legacy_requests() {
    use sync_core::incoming::admission::Pending;
    use sync_vault_store::Status;
    let mut row = indexed();
    row.set_restore_intent("sealed request".into());
    row.pending_op = Some(sync_content::Operation::Upsert);
    row.pending_mutation_id = Some("pre-upgrade".into());
    assert_eq!(record(&row).pending, Pending::Partial);
    assert!(record(&row).restore_intent);
    row.pending_status = Some(Status::Pending);
    row.base_revision = 4;
    row.pending_hash.clone_from(&row.local_hash);
    row.pending_encrypted_metadata = Some("metadata".into());
    row.pending_created_at = Some(1.);
    for (marker, queued, deleted_after) in [
        ("queuedV2MutationId", true, false),
        ("deletedAfterV2MutationId", false, true),
    ] {
        let mut saved = row.clone();
        saved.extra.insert(marker.into(), "pre-upgrade".into());
        let bytes = serde_json::to_vec(&saved).unwrap();
        let restored: Record = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(restored, saved);
        assert_eq!(record(&restored).pending, Pending::Complete);
        let snapshot = restored.state();
        let pending = state::pending(&snapshot).unwrap().unwrap();
        assert_eq!(
            pending.publication,
            Publication::Legacy {
                operation: "pre-upgrade",
                queued,
                deleted_after,
            }
        );
        assert!(pending.outgoing().is_err());
    }
}

#[test]
fn an_upgraded_revision_without_a_digest_requires_a_verified_source() {
    use sync_content::{ContentRef, v3::KeyVersion};
    use sync_core::{Resolution, planner::state::Image};
    let mut record = indexed();
    record.remote_revision += 1;
    record.remote_path = Some("renamed.md".into());
    record.remote_hash = None;
    record.remote_v3 = Some(Box::new(sync_vault_store::RevisionInfo {
        content_ref: Some(ContentRef::WholeV2(id(6))),
        metadata_key_version: KeyVersion::MIN,
        content_key_version: None,
        length: None,
    }));
    let stored = record.state();
    let view = state::view(&stored, stored.remote.as_ref()).unwrap();
    assert_eq!(
        view.remote.unwrap().image,
        Image::Whole(path_id("renamed.md"))
    );
    assert!(view.observation(Policy::default()).is_err());
    assert_eq!(view.compare(Policy::default()), Ok(Resolution::Download));
    record.local_hash = Some("cd".repeat(32));
    let mut stored = record.state();
    let view = state::view(&stored, stored.remote.as_ref()).unwrap();
    assert_eq!(view.compare(Policy::default()), Ok(Resolution::Conflict));
    stored.remote.as_mut().unwrap().entry_id = id(7).to_string();
    assert!(state::view(&stored, stored.remote.as_ref()).is_err());
}
