use serde::Deserialize;
use sync_merge::{MergeFailure, MergeStrategy};

const VECTORS: &str = include_str!("../../../packages/sync-runtime/tests/fixtures/decisions.json");

#[derive(Deserialize)]
struct Cases {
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
            Expected::Clean { text } => Ok(text.into_bytes()),
            Expected::Conflict => Err(MergeFailure::Conflict),
        };
        assert_eq!(
            MergeStrategy::Text.merge(
                case.base.as_bytes(),
                case.local.as_bytes(),
                case.remote.as_bytes()
            ),
            expected
        );
    }
}
