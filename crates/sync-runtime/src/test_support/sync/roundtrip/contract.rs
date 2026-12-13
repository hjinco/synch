//! The SQLite API runs this same trace against its commit and query services.
use super::*;

#[test]
fn replication_contract() {
    let steps: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../apps/api/test/fixtures/replication.json"
    ))
    .unwrap();
    let remote = Remote::default();
    for step in steps {
        if let Some(rows) = step["mutations"].as_array() {
            let mut results = remote.commit_batch(rows.clone());
            for result in &mut results {
                result.as_object_mut().unwrap().remove("message");
            }
            assert_eq!(json!(results), step["results"]);
            assert_eq!(remote.cursor.get(), step["cursor"]);
            continue;
        }
        let request = serde_json::from_value(step["list"].clone()).unwrap();
        match remote.list(&request) {
            Err(code) => assert_eq!(code, step["error"]),
            Ok(page) => {
                let entries: Vec<_> = page.entries.iter().map(|s| json!({
                    "entryId":s.entry_id, "revision":s.revision, "updatedSeq":s.updated_seq, "deleted":s.deleted
                })).collect();
                assert_eq!(
                    json!({
                        "targetCursor":page.target_cursor, "hasMore":page.has_more,
                        "nextAfter":page.next_after, "entries":entries
                    }),
                    step["page"]
                );
            }
        }
    }
}
