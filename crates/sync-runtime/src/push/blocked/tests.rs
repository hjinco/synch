use super::*;
use crate::{coordinator::Resources, realtime::SyncProtocol};
use crate::{local_fixture::EmptyOwners, test_support::Memory};
use futures_util::FutureExt;
use serde_json::{Value, json};
use std::pin::pin;
use sync_vault_store::fixture::*;

fn block(store: &Memory, id: &str, size: Option<u64>) -> Value {
    let mut row = mutation(id);
    row["status"] = json!("blocked");
    row["blockedReason"] = json!("file_too_large");
    row["blockedEncryptedSizeBytes"] = json!(size);
    row["blockedMaxFileSizeBytes"] = json!(10);
    apply(store, json!({"markDirty":{"mutation":row}})).unwrap();
    row
}

#[test]
fn v3_schedules_size_rechecks_without_announcing_or_releasing_the_warning() {
    let store = Memory::default();
    let connect = || {
        let changes = Changes::default();
        block_on(unblock::<_, _, String>(
            &Coordinator::default(),
            &EmptyOwners,
            &store,
            SyncProtocol::V3,
            0,
            &changes,
        ))
        .unwrap();
        assert!(!changes.changed());
        changes.needs_push()
    };
    assert!(!connect());
    let mut path = block(&store, "path", Some(1));
    path["blockedReason"] = json!("incompatible_path");
    apply(&store, json!({"markDirty":{"mutation":path}})).unwrap();
    assert!(!connect());
    block(&store, "large", Some(100));
    let before = store.get("large");
    assert!(connect());
    assert_eq!(store.get("large"), before);
}

#[test]
fn changed_limits_release_only_eligible_mutations_and_preserve_identity() {
    let store = Memory::default();
    let state = Coordinator::default();
    block(&store, "equal", Some(100));
    block(&store, "larger", Some(101));
    block(&store, "unknown", None);
    let mut path = block(&store, "path", Some(1));
    path["blockedReason"] = json!("incompatible_path");
    apply(&store, json!({"markDirty":{"mutation":path}})).unwrap();

    let changes = Changes::default();
    block_on(unblock::<_, _, String>(
        &state,
        &EmptyOwners,
        &store,
        SyncProtocol::V2,
        100,
        &changes,
    ))
    .unwrap();
    assert!(changes.changed());
    let row = ask(&store, json!({"dirty":"equal"}));
    assert_eq!(row["mutationId"], "m-equal");
    assert_eq!(row["encryptedMetadata"], "sealed");
    assert_eq!(row["baseRevision"], 1);
    for field in [
        "status",
        "blockedReason",
        "blockedEncryptedSizeBytes",
        "blockedMaxFileSizeBytes",
    ] {
        assert!(row.get(field).is_none(), "{field}");
    }
    assert_eq!(
        store.get("unknown").unwrap().pending_status,
        Some(store::Status::Blocked)
    );
    assert_eq!(
        store
            .get("larger")
            .unwrap()
            .pending_blocked_encrypted_size_bytes,
        Some(101)
    );
    let changes = Changes::default();
    block_on(unblock::<_, _, String>(
        &state,
        &EmptyOwners,
        &store,
        SyncProtocol::V2,
        0,
        &changes,
    ))
    .unwrap();
    assert!(changes.changed());
    let changes = Changes::default();
    block_on(unblock::<_, _, String>(
        &state,
        &EmptyOwners,
        &store,
        SyncProtocol::V2,
        0,
        &changes,
    ))
    .unwrap();
    assert!(!changes.changed());
    for id in ["larger", "unknown"] {
        let row = ask(&store, json!({"dirty": id}));
        assert_eq!(row["mutationId"], format!("m-{id}"));
        assert!(row.get("blockedReason").is_none());
        assert!(row.get("status").is_none());
    }
    assert_eq!(
        store.get("path").unwrap().pending_status,
        Some(store::Status::Blocked)
    );
}

#[test]
fn rechecks_the_current_mutation_after_waiting_for_the_entry_lock() {
    for (field, value) in [
        ("blockedEncryptedSizeBytes", json!(150)),
        ("blockedReason", json!("incompatible_path")),
        ("baseRevision", json!(3)),
        ("mutationId", json!("replacement")),
    ] {
        let store = Memory::default();
        let state = Coordinator::default();
        let mut row = block(&store, "a", Some(50));
        let guard = block_on(
            state
                .request(
                    Resources {
                        entries: vec!["a".into()],
                        paths: vec![],
                    },
                    None,
                )
                .resolve(&EmptyOwners),
        )
        .unwrap();
        let changes = Changes::default();
        let mut work = pin!(unblock::<_, _, String>(
            &state,
            &EmptyOwners,
            &store,
            SyncProtocol::V2,
            100,
            &changes
        ));
        assert!(work.as_mut().now_or_never().is_none());
        row[field] = value.clone();
        apply(&store, json!({"markDirty":{"mutation":row}})).unwrap();
        drop(guard);
        block_on(work).unwrap();
        assert!(!changes.changed(), "{field}");
        let current = ask(&store, json!({"dirty":"a"}));
        assert_eq!(current["status"], "blocked");
        assert_eq!(current[field], value);
    }
}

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
fn only_a_missing_reason_gets_the_legacy_size_default() {
    assert_eq!(Reason::from_stored(None), Ok(Reason::FileTooLarge));
    assert!(Reason::from_stored(Some("unknown")).is_err());
}

#[test]
fn remote_warnings_replace_local_sizes_in_place_and_ignore_deleted_or_portable_paths() {
    let store = Memory::default();
    block(&store, "local", Some(123));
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
        assert_eq!(warning.encrypted_size_bytes, None);
        assert_eq!(warning.max_file_size_bytes, None);
    }
}

#[test]
fn a_later_store_failure_preserves_the_release_and_its_notification() {
    let store = Memory::default();
    let state = Coordinator::default();
    for id in ["a", "b"] {
        block(&store, id, Some(20));
    }
    let guard = block_on(
        state
            .request(
                Resources {
                    entries: vec!["b".into()],
                    paths: vec![],
                },
                None,
            )
            .resolve(&EmptyOwners),
    )
    .unwrap();
    let changes = Changes::default();
    let mut work = pin!(unblock::<_, _, String>(
        &state,
        &EmptyOwners,
        &store,
        SyncProtocol::V2,
        20,
        &changes
    ));
    assert!(work.as_mut().now_or_never().is_none());
    assert!(changes.changed());
    store.offline.set(true);
    drop(guard);
    let mut notified = false;
    let result = changes.finish(block_on(work), || {
        notified = true;
        Err("notification failed".into())
    });
    assert_eq!(result.unwrap_err(), "store offline");
    assert!(notified);
    assert!(ask(&store, json!({"dirty":"a"})).get("status").is_none());
    assert_eq!(ask(&store, json!({"dirty":"b"}))["status"], "blocked");
}

#[test]
fn legacy_warnings_and_retries_keep_mixed_and_v3_rows_intact() {
    let store = Memory::default();
    let mixed = "00000000-0000-4000-8000-00000000000b";
    let new = "00000000-0000-4000-8000-00000000000c";
    let info = json!({"metadataKeyVersion":9,"contentKeyVersion":7,"length":3,
        "contentRef":{"rootKind":"block","rootId":"00000000-0000-4000-8000-000000000002"}});
    block(&store, "legacy", Some(9));
    block(&store, mixed, Some(9));
    apply(
        &store,
        json!({"applyRemote":{
            "entryId":mixed,"revision":2,"path":"mixed.md","deleted":false,"updatedAt":2,
            "v3":info,"blobId":null,"hash":"ab".repeat(32)
        }}),
    )
    .unwrap();
    let envelope = json!({"version":2,"keyVersion":9,"nonce":"AAAAAAAAAAAAAAAA","ciphertext":"AAAAAAAAAAAAAAAAAAAAAA=="});
    apply(&store, json!({"markDirty":{"mutation":{
        "entryId":new,"mutationId":"00000000-0000-4000-8000-000000000004",
        "op":"upsert","createdAt":2,"baseRevision":0,"status":"blocked","blockedReason":"file_too_large",
        "blockedEncryptedSizeBytes":9,"encryptedMetadata":envelope.to_string(),
        "v3":info,"blobId":null,"hash":"cd".repeat(32)
    }}})).unwrap();
    let before = [store.get(mixed), store.get(new)];
    let warnings = block_on(list(&store, &Paths)).unwrap();
    assert!(warnings.iter().any(|w| w.path == "한글:1.md"));
    let changes = Changes::default();
    block_on(unblock::<_, _, String>(
        &Coordinator::default(),
        &EmptyOwners,
        &store,
        SyncProtocol::V2,
        10,
        &changes,
    ))
    .unwrap();
    assert!(changes.changed());
    assert_eq!(
        store.get("legacy").unwrap().pending_status,
        Some(store::Status::Pending)
    );
    assert_eq!([store.get(mixed), store.get(new)], before);
}
