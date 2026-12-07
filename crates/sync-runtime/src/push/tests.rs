use super::prepare::{self, Action, block_oversized};
use super::*;
use serde_json::{Value, from_value, json};

fn mutation() -> Value {
    json!({"op":"upsert","baseRevision":1,"blobId":"b","baseBlobId":"b","hash":"h","baseHash":"h"})
}

#[test]
fn upload_checks_portability_and_selects_merge_bases_before_io() {
    let inspect = |path: &str, mutation: Value| {
        let mut input = mutation;
        input["entryId"] = json!("e");
        input["mutationId"] = json!("m");
        input["metadataHash"] = json!("h");
        input["path"] = json!(path);
        prepare::inspect(&from_value(input).unwrap())
    };
    assert_eq!(inspect("note:bad.md", mutation()).unwrap(), Action::Block);
    let mut delete = mutation();
    delete["op"] = json!("delete");
    assert_eq!(inspect("note:bad.md", delete).unwrap(), Action::Delete);
    assert_eq!(
        inspect("folder/note.MD", mutation()).unwrap(),
        Action::Upload {
            reuse_base: true,
            retain_ciphertext: true
        }
    );
    let mut changed = mutation();
    changed["blobId"] = json!("new");
    assert_eq!(
        inspect("image.png", changed.clone()).unwrap(),
        Action::Upload {
            reuse_base: false,
            retain_ciphertext: false
        }
    );
    changed["hash"] = json!("other");
    assert!(inspect("image.png", changed).is_err());
}

#[test]
fn replacement_uses_current_remote_or_queued_base_and_verified_ciphertext_size() {
    use crate::local_fixture::{Log, Logged};
    use futures_util::FutureExt;
    struct Io(Log);
    impl Logged for Io {
        fn log(&self) -> &Log {
            &self.0
        }
    }
    let io = Io(Log::default());
    let replace = |remote: Value, limit: u64| {
        let file = from_value(
            json!({"mutation":mutation(),"remote":remote,"limit":limit,"storedBytes":42,
            "entryId":"e","path":"A.md","localPath":"a.md","hash":"changed","plaintextBytes":23}),
        )
        .unwrap();
        serde_json::to_value(
            prepare::replace_changed(&io, file)
                .now_or_never()
                .unwrap()
                .unwrap(),
        )
        .unwrap()
    };
    let remote =
        json!({"entryId":"e","revision":4,"deleted":true,"updatedAt":2,"blobId":null,"hash":null});
    let blocked = replace(remote, 41);
    assert_eq!(blocked["local"]["localSize"], 23.0);
    assert_eq!(blocked["local"]["path"], "a.md");
    assert_eq!(blocked["dirty"]["baseRevision"], 4);
    assert_eq!(blocked["dirty"]["baseBlobId"], Value::Null);
    assert_eq!(blocked["dirty"]["blockedEncryptedSizeBytes"], 42);
    assert_eq!(blocked["dirty"]["blockedMaxFileSizeBytes"], 41);
    assert_eq!(io.0.seals.borrow()[0][0], "A.md");
    for limit in [0, 42] {
        let queued = replace(Value::Null, limit);
        assert_eq!(queued["dirty"]["baseRevision"], 1);
        assert_eq!(queued["dirty"]["baseBlobId"], "b");
        assert_eq!(queued["dirty"]["baseHash"], "h");
        assert!(queued["dirty"].get("blockedReason").is_none());
    }
}

#[test]
fn oversized_upload_requires_a_matching_live_cached_hash() {
    let input = json!({"path":"a.md","hash":"h","stat":{"mtime":10.125,"size":5},
        "local":{"entryId":"e","updatedAt":1,"path":"a.md","deleted":false,"hash":"h","localMtime":10.125,"localSize":5}});
    assert!(block_oversized(from_value(input.clone()).unwrap()));
    for (field, value) in [
        ("/local", Value::Null),
        ("/local/deleted", json!(true)),
        ("/local/path", json!("other.md")),
        ("/local/hash", json!("old")),
        ("/stat/mtime", json!(10.126)),
        ("/stat/size", json!(4)),
    ] {
        let mut stale = input.clone();
        *stale.pointer_mut(field).unwrap() = value;
        assert!(!block_oversized(from_value(stale).unwrap()), "{field}");
    }
}

#[test]
fn missing_uploads_are_forgotten_but_only_reused_bases_get_a_new_id() {
    for code in ["blob_not_found", "blob_not_staged"] {
        let mut input = json!({"mutation":mutation(),"code":code});
        assert_eq!(
            rejection(from_value(input.clone()).unwrap()),
            Rejection::ReplaceBase
        );
        input["mutation"]["baseRevision"] = json!(0);
        assert_eq!(
            rejection(from_value(input).unwrap()),
            Rejection::ForgetAndFail
        );
    }
}

#[test]
fn only_comparable_unequal_revisions_can_trigger_stale_or_conflict_handling() {
    for (expected, received, action) in [
        (Some(2_u64), Some(1_u64), Rejection::Stale),
        (Some(1), Some(1 << 33), Rejection::Conflict),
        (Some(1), Some(1), Rejection::Fail),
        (None, Some(1), Rejection::Fail),
        (Some(2), None, Rejection::Fail),
    ] {
        assert_eq!(
            rejection(RejectionInput {
                mutation: from_value(mutation()).unwrap(),
                code: "stale_revision".into(),
                expected,
                received
            }),
            action
        );
    }
}
