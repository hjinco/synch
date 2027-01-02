//! Compare an authenticated remote revision with this entry's installed base.
//! A v2 base can match an authenticated whole root after migration. Once the
//! base is v3, compare the entire descriptor, including the metadata key.
use sync_content::ContentRef;
use sync_vault_store::{BaseRow, RemoteRow};

/// Recover the installed identity when a verified source survived publication.
pub(super) fn from_base(base: &BaseRow) -> RemoteRow {
    RemoteRow {
        entry_id: base.entry_id.clone(),
        path: base.path.clone(),
        revision: base.revision,
        v3: base.v3.clone(),
        blob_id: base.blob_id.clone(),
        hash: base.hash.clone(),
        deleted: base.deleted,
        updated_at: 0.,
    }
}

pub(super) fn same_content(base: &BaseRow, row: &RemoteRow) -> bool {
    // A replica upgraded in place may still identify this exact
    // revision by its v2 blob ID.
    let same_root = match (&base.v3, &row.v3) {
        (None, Some(_)) if base.deleted && row.deleted => true,
        (None, Some(info)) => matches!(info.content_ref, Some(ContentRef::WholeV2(root))
            if base.blob_id.as_ref() == Some(&root.to_string())),
        _ => row.v3 == base.v3,
    };
    same_root && row.hash == base.hash && row.deleted == base.deleted
}

/// A newer revision still needs reconciliation. An older one, or a different
/// revision at the installed number, must never be applied.
pub(super) fn same_revision(base: &BaseRow, row: &RemoteRow) -> Result<bool, &'static str> {
    if row.revision <= base.revision {
        if row.revision == base.revision && row.path == base.path && same_content(base, row) {
            return Ok(true);
        }
        return Err("Stale or conflicting remote revision");
    }
    Ok(false)
}

pub(super) fn matches_upgrade_base(base: &BaseRow, row: &RemoteRow) -> Result<bool, &'static str> {
    // 0.7.0 sometimes installed a collision copy under a device-local name
    // and stored that name as the base path. Neither name can authorize a write.
    if base.revision == row.revision && base.path != row.path && same_content(base, row) {
        return Ok(false);
    }
    same_revision(base, row)
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_content::v3::{Id, KeyVersion};
    use sync_vault_store::{Record, RevisionInfo};

    fn upgraded() -> (BaseRow, RemoteRow) {
        let root: Id = "00000000-0000-4000-8000-000000000001".parse().unwrap();
        let mut record = Record::empty("entry".into());
        record.base_deleted = false;
        record.base_revision = 7;
        record.base_path = Some("file.md".into());
        record.base_hash = Some("ab".repeat(32));
        record.base_blob_id = Some(root.to_string());
        let base = record.base();
        let remote = RemoteRow {
            entry_id: base.entry_id.clone(),
            path: base.path.clone(),
            revision: base.revision,
            v3: Some(Box::new(RevisionInfo {
                metadata_key_version: KeyVersion::MIN,
                content_key_version: Some(KeyVersion::MIN),
                content_ref: Some(ContentRef::WholeV2(root)),
                length: Some(2),
            })),
            hash: base.hash.clone(),
            blob_id: None,
            deleted: false,
            updated_at: 100.0,
        };
        (base, remote)
    }

    #[test]
    fn upgraded_content_must_match_the_original_root_and_digest() {
        let (base, mut row) = upgraded();
        assert_eq!(same_revision(&base, &row), Ok(true));
        row.updated_at += 1.0;
        assert_eq!(same_revision(&base, &row), Ok(true));
        row.hash = None;
        assert!(same_revision(&base, &row).is_err());
        row.hash = base.hash.clone();
        let other = "00000000-0000-4000-8000-000000000002".parse().unwrap();
        let root = base.blob_id.as_ref().unwrap().parse().unwrap();
        for reference in [
            ContentRef::WholeV2(other),
            ContentRef::Block(root),
            ContentRef::Manifest(root),
        ] {
            row.v3.as_mut().unwrap().content_ref = Some(reference);
            assert!(same_revision(&base, &row).is_err());
        }
    }

    #[test]
    fn identical_content_cannot_authorize_a_stale_or_renamed_revision() {
        let (base, mut row) = upgraded();
        row.path = Some("alias.md".into());
        assert!(same_content(&base, &row));
        assert_eq!(matches_upgrade_base(&base, &row), Ok(false));
        assert!(same_revision(&base, &row).is_err());
        let saved_hash = row.hash.take();
        assert!(matches_upgrade_base(&base, &row).is_err());
        row.hash = saved_hash;
        row.path = base.path.clone();
        row.revision -= 1;
        assert!(same_revision(&base, &row).is_err());
        row.revision = base.revision + 1;
        assert_eq!(same_revision(&base, &row), Ok(false));
    }

    #[test]
    fn installed_v3_requires_the_exact_descriptor_even_for_a_whole_root() {
        let (mut base, mut row) = upgraded();
        base.blob_id = None;
        base.v3 = row.v3.clone();
        assert_eq!(same_revision(&base, &row), Ok(true));
        row.v3.as_mut().unwrap().metadata_key_version = KeyVersion::new(2).unwrap();
        assert!(same_revision(&base, &row).is_err());
        row.v3 = base.v3.clone();
        row.v3.as_mut().unwrap().length = Some(3);
        assert!(same_revision(&base, &row).is_err());
    }

    #[test]
    fn upgraded_tombstones_match_without_a_live_root() {
        let (mut base, mut row) = upgraded();
        base.deleted = true;
        base.hash = None;
        row.deleted = true;
        row.hash = None;
        let info = row.v3.as_mut().unwrap();
        info.content_ref = None;
        info.length = None;
        info.content_key_version = None;
        assert_eq!(same_revision(&base, &row), Ok(true));
        base.deleted = false;
        assert!(same_revision(&base, &row).is_err());
    }
}
