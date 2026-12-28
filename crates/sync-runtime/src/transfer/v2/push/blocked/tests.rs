use super::*;
use crate::test_support::Memory;
use serde_json::json;
use sync_vault_store::fixture::*;

struct Paths;
impl MetadataReader for Paths {
    type Error = String;
    async fn path(&self, ciphertext: &str, context: &MetadataContext) -> Result<String, String> {
        assert_eq!(ciphertext, "sealed");
        assert_eq!(context.revision, 2);
        Ok("한글:1.md".into())
    }
}

#[test]
fn every_blocked_reason_survives_reopening_and_appears_in_warnings() {
    use serde::{
        Deserialize,
        de::value::{Error, U32Deserializer},
    };

    // Serde assigns each enum variant a consecutive index. Enumerate independently
    // so omitting a new reason from ALL cannot silently hide a local change.
    let declared: Vec<_> = (0u32..)
        .map_while(|i| Reason::deserialize(U32Deserializer::<Error>::new(i)).ok())
        .collect();
    assert_eq!(declared, Reason::ALL);
    for reason in declared {
        let store = Memory::default();
        let mut row = mutation("a");
        row["status"] = json!("blocked");
        row["blockedReason"] = json!(reason);
        apply(&store, json!({"markDirty": {"mutation": row}})).unwrap();

        let reopened = Memory::default();
        store.reopen_into(&reopened);
        assert!(!block_on(store::has_pending(&reopened)).unwrap());
        assert!(block_on(store::has_local_changes(&reopened)).unwrap());
        let warnings = block_on(list(&reopened, &Paths)).unwrap();
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].reason, reason);
        assert_eq!(json!(warnings[0])["reason"], reason.as_str());
    }
}

#[test]
fn invalid_reasons_are_rejected() {
    assert!(Reason::from_stored(None).is_err());
    assert!(Reason::from_stored(Some("unknown")).is_err());
}

#[test]
fn remote_warnings_deduplicate_paths_and_ignore_deleted_or_portable_paths() {
    let store = Memory::default();
    let mut row = mutation("local");
    row["status"] = json!("blocked");
    row["blockedReason"] = json!("incompatible_path");
    apply(&store, json!({"markDirty":{"mutation":row}})).unwrap();
    for (id, path, deleted) in [
        ("a", "CON.txt", false),
        ("b", "한글:1.md", false),
        ("c", "gone:2.md", true),
        ("d", "한글.md", false),
    ] {
        let mut row = remote(id, path, 1);
        row["deleted"] = json!(deleted);
        apply(&store, json!({"applyRemote":row})).unwrap();
    }
    let warnings = block_on(list(&store, &Paths)).unwrap();
    assert_eq!(
        warnings.iter().map(|w| w.path.as_str()).collect::<Vec<_>>(),
        ["한글:1.md", "CON.txt"]
    );
    for warning in warnings {
        assert_eq!(warning.reason, Reason::IncompatiblePath);
    }
}
