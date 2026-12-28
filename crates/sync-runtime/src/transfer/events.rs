//! File callbacks belong to the transfer lifecycle, even with recording disabled.
use serde::Serialize;
use sync_resources::transfer::Direction;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileStatus<'a> {
    FileSyncStarted,
    FileSyncCompleted { revision: u64 },
    FileSyncFailed { reason: &'a str },
}

#[derive(Serialize)]
pub struct FileEvent<'a, O> {
    pub direction: Direction,
    pub operation: O,
    pub path: &'a str,
    #[serde(flatten)]
    pub status: FileStatus<'a>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    #[test]
    fn file_status_is_flattened_into_the_host_event() {
        let event = |status| {
            to_value(FileEvent {
                direction: Direction::Download,
                operation: "upsert",
                path: "노트.md",
                status,
            })
            .unwrap()
        };
        assert_eq!(
            event(FileStatus::FileSyncStarted),
            json!({"direction":"download", "operation":"upsert", "path":"노트.md", "type":"file_sync_started"})
        );
        assert_eq!(
            event(FileStatus::FileSyncCompleted { revision: 7 }),
            json!({"direction":"download", "operation":"upsert", "path":"노트.md", "type":"file_sync_completed", "revision":7})
        );
        assert_eq!(
            event(FileStatus::FileSyncFailed {
                reason: "apply_failed"
            }),
            json!({"direction":"download", "operation":"upsert", "path":"노트.md", "type":"file_sync_failed", "reason":"apply_failed"})
        );
    }
}
