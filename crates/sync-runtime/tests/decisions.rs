use serde::Deserialize;
use serde_json::{Value, to_value};
use sync_runtime::reconcile::{Action, File, Missing, Scan, plan_reconcile};
use sync_runtime::{checkpoint, merge_text3, pull, push};

const VECTORS: &str = include_str!("../../../packages/sync-runtime/fixtures/decisions.json");

#[derive(Deserialize)]
struct Example<T> {
    input: T,
    expected: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Batch {
    ready: usize,
    timer_expired: bool,
    preparation_finished: bool,
    waiting_for_memory: bool,
}

#[derive(Deserialize)]
struct Cursor {
    current: u64,
    accepted: Vec<u64>,
    expected: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cases {
    pull_windows: Vec<Example<pull::PullInput>>,
    push_selection: Vec<Example<push::PushInput>>,
    push_batches: Vec<Example<Batch>>,
    cursors: Vec<Cursor>,
    merges: Vec<Merge>,
}

#[derive(Deserialize)]
struct Merge {
    base: String,
    local: String,
    remote: String,
    expected: Expected,
}

#[derive(Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
enum Expected {
    Clean { text: String },
    Conflict,
}

#[test]
fn shared_merge_vectors() {
    let cases: Cases = serde_json::from_str(VECTORS).unwrap();
    for case in cases.merges {
        let expected = match case.expected {
            Expected::Clean { text } => Some(text),
            Expected::Conflict => None,
        };
        assert_eq!(merge_text3(&case.base, &case.local, &case.remote), expected);
    }
}

#[test]
fn preserves_owners_and_consumes_equal_hashes_in_scan_order() {
    let files = [true, false, false, false].map(|has_owner| File {
        hash: "same".into(),
        matching_path_hash: None,
        has_owner,
    });
    let missing = ["first", "second", "removed"].map(|id| Missing {
        entry_id: id.into(),
        hash: (id != "removed").then(|| "same".into()),
        has_path: true,
        base_revision: Some(1),
    });
    assert_eq!(
        plan_reconcile(&Scan {
            files: files.into(),
            missing: missing.into()
        }),
        [
            Action::Upsert {
                file: 0,
                rename: None
            },
            Action::Upsert {
                file: 1,
                rename: Some(0)
            },
            Action::Upsert {
                file: 2,
                rename: Some(1)
            },
            Action::Upsert {
                file: 3,
                rename: None
            },
            Action::Delete { missing: 2 },
        ]
    );
}

#[test]
fn shared_transfer_and_checkpoint_vectors() {
    let cases: Cases = serde_json::from_str(VECTORS).unwrap();
    for case in cases.pull_windows {
        assert_eq!(
            to_value(pull::plan_pull(&case.input)).unwrap(),
            case.expected
        );
    }
    for case in cases.push_selection {
        assert_eq!(
            to_value(push::plan_push(case.input)).unwrap(),
            case.expected
        );
    }
    for case in cases.push_batches {
        let b = case.input;
        assert_eq!(
            push::batch_size(
                b.ready,
                b.timer_expired,
                b.preparation_finished,
                b.waiting_for_memory
            ),
            case.expected
        );
    }
    for case in cases.cursors {
        let mut checkpoint = checkpoint::PushCheckpoint::new(case.current);
        for seq in case.accepted {
            checkpoint.acknowledge(seq);
        }
        assert_eq!(checkpoint.cursor(), case.expected["cursor"]);
        assert_eq!(checkpoint.needs_pull(), case.expected["needsPull"]);
    }
}
