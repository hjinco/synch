use crate::checkpoint;
use serde::Deserialize;
use serde_json::Value;
use sync_merge::MergeStrategy;

const VECTORS: &str =
    include_str!("../../../../packages/sync-runtime/tests/fixtures/decisions.json");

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
            Expected::Clean { text } => Some(text.into_bytes()),
            Expected::Conflict => None,
        };
        assert_eq!(
            MergeStrategy::Text
                .merge(
                    case.base.as_bytes(),
                    case.local.as_bytes(),
                    case.remote.as_bytes()
                )
                .ok(),
            expected
        );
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

#[test]
fn every_short_ack_trace_advances_only_over_a_contiguous_prefix() {
    // All length-six sequences over an old ACK, the initial cursor and four
    // future ACKs. Check every prefix, including duplicates and unfilled gaps.
    for base in [1, crate::MAX_SAFE_INTEGER - 4, u64::MAX - 4] {
        for trace in 0..6u32.pow(6) {
            let mut digits = trace;
            let mut seen = [false; 4];
            let mut checkpoint = checkpoint::PushCheckpoint::new(base);
            for _ in 0..6 {
                let slot = (digits % 6) as usize;
                digits /= 6;
                checkpoint.acknowledge(base - 1 + slot as u64);
                if slot >= 2 {
                    seen[slot - 2] = true;
                }
                // Each prefix occurs in every possible continuation. Check it
                // only on the trace whose remaining base-six digits are zero.
                if digits != 0 {
                    continue;
                }
                let prefix = seen.iter().take_while(|&&ack| ack).count() as u64;
                let highest = seen
                    .iter()
                    .rposition(|&ack| ack)
                    .map_or(0, |i| i as u64 + 1);
                assert_eq!(
                    checkpoint.cursor(),
                    base + prefix,
                    "base={base} trace={trace}"
                );
                assert_eq!(checkpoint.highest(), base + highest);
                assert_eq!(checkpoint.needs_pull(), prefix < highest);
            }
        }
    }
}
