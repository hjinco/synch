use super::*;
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
