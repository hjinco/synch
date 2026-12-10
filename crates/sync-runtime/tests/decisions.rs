use serde::Deserialize;
use serde_json::Value;
use sync_runtime::{checkpoint, merge_text3};

const VECTORS: &str = include_str!("../../../packages/sync-runtime/tests/fixtures/decisions.json");

#[derive(Deserialize)]
struct Cursor {
    current: u64,
    accepted: Vec<u64>,
    expected: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Cases {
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
fn shared_checkpoint_vectors() {
    let cases: Cases = serde_json::from_str(VECTORS).unwrap();
    for case in cases.cursors {
        let mut checkpoint = checkpoint::PushCheckpoint::new(case.current);
        for seq in case.accepted {
            checkpoint.acknowledge(seq);
        }
        assert_eq!(checkpoint.cursor(), case.expected["cursor"]);
        assert_eq!(checkpoint.needs_pull(), case.expected["needsPull"]);
    }
}
