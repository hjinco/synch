//! Pagination shared by both authenticated listings. Payload validation belongs to each protocol.
use serde::{Deserialize, Serialize};

#[derive(Clone, Deserialize, Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct After {
    pub updated_seq: u64,
    pub entry_id: String,
}
#[derive(Serialize)]
#[cfg_attr(test, derive(Deserialize))]
#[serde(rename_all = "camelCase")]
pub struct Request {
    pub since_cursor: u64,
    pub target_cursor: Option<u64>,
    pub after: Option<After>,
    pub limit: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_ids: Option<Vec<String>>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Page<T> {
    #[serde(deserialize_with = "crate::safe_integer")]
    pub target_cursor: u64,
    pub has_more: bool,
    pub next_after: Option<After>,
    pub entries: Vec<T>,
}

impl<T> Page<T> {
    pub(crate) fn matches_target(&self, target: Option<u64>) -> bool {
        target.is_none_or(|expected| expected == self.target_cursor)
    }

    pub(crate) fn advances(&self, after: Option<&After>) -> bool {
        self.next_after.as_ref().is_some_and(|next| {
            after.is_none_or(|previous| previous.precedes(next.updated_seq, &next.entry_id))
        })
    }
}

impl After {
    // Legacy IDs use JavaScript string order. This also orders canonical v3 UUIDs.
    pub(crate) fn precedes(&self, seq: u64, id: &str) -> bool {
        self.updated_seq < seq
            || self.updated_seq == seq
                && self.entry_id.encode_utf16().cmp(id.encode_utf16()).is_lt()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn cursor_ties_follow_javascript_order_for_legacy_ids() {
        let previous = After {
            updated_seq: 5,
            entry_id: "\u{10000}".into(),
        };
        assert!(previous.precedes(5, "\u{e000}"));
        assert!(!previous.precedes(5, &previous.entry_id));
        assert!(!previous.precedes(4, "\u{e000}"));
        assert!(previous.precedes(6, "a"));
    }

    #[test]
    fn cursors_must_stay_exact_in_javascript() {
        let page = |cursor: u64| {
            serde_json::from_value::<Page<()>>(json!({
                "targetCursor": cursor, "hasMore": false, "nextAfter": null, "entries": [],
            }))
        };
        assert_eq!(
            page(sync_platform::MAX_SAFE_INTEGER).unwrap().target_cursor,
            sync_platform::MAX_SAFE_INTEGER
        );
        assert!(page(sync_platform::MAX_SAFE_INTEGER + 1).is_err());
    }
}
