//! File events shared by every host. Stage starts repeat the path and size so
//! a bounded log remains readable after older stages have been evicted.
use serde::Serialize;
use std::{
    cell::Cell,
    sync::atomic::{AtomicU64, Ordering},
};
use sync_resources::transfer::Direction;

static NEXT_ID: AtomicU64 = AtomicU64::new(1);
const CHECKPOINT_BYTES: f64 = 8. * 1024. * 1024.;

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FileStatus<'a> {
    FileSyncStarted,
    FileSyncCompleted { revision: u64 },
    FileSyncFailed { reason: &'a str },
    FileSyncSkipped { reason: &'a str },
}

#[derive(Serialize)]
pub struct FileEvent<'a, O> {
    pub direction: Direction,
    pub operation: O,
    pub path: &'a str,
    #[serde(flatten)]
    pub status: FileStatus<'a>,
}

pub struct Transfer {
    id: u64,
    direction: Direction,
    path: String,
    size: Cell<Option<f64>>,
    changed: Cell<bool>,
}

#[derive(Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum StageStatus {
    Started,
    Completed,
    Failed,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stage<'a> {
    #[serde(rename = "type")]
    kind: &'static str,
    direction: Direction,
    operation_id: u64,
    stage: &'a str,
    status: StageStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    path: Option<&'a str>,
    // An unknown size is explicit null. An unchanged size is omitted on end.
    #[serde(skip_serializing_if = "Option::is_none")]
    size_bytes: Option<Option<f64>>,
}

impl Transfer {
    pub fn new(direction: Direction, path: &str, size: Option<f64>) -> Self {
        Self {
            id: NEXT_ID.fetch_add(1, Ordering::Relaxed),
            direction,
            path: path.into(),
            size: Cell::new(size),
            changed: Cell::new(false),
        }
    }

    pub fn observe(&self, bytes: f64) {
        if self.size.replace(Some(bytes)) != Some(bytes) {
            self.changed.set(true);
        }
    }

    pub fn start<'a>(&'a self, stage: &'a str) -> Stage<'a> {
        self.event(stage, StageStatus::Started)
    }

    pub fn end<'a>(&'a self, stage: &'a str, success: bool) -> Stage<'a> {
        self.event(
            stage,
            if success {
                StageStatus::Completed
            } else {
                StageStatus::Failed
            },
        )
    }

    fn event<'a>(&'a self, stage: &'a str, status: StageStatus) -> Stage<'a> {
        let start = status == StageStatus::Started;
        let changed = self.changed.replace(false);
        Stage {
            kind: "file_transfer_stage",
            direction: self.direction,
            operation_id: self.id,
            stage,
            status,
            path: start.then_some(&self.path),
            size_bytes: (start || changed).then_some(self.size.get()),
        }
    }
}

impl Stage<'_> {
    pub fn checkpoint(&self) -> bool {
        self.status == StageStatus::Started
            && self
                .size_bytes
                .flatten()
                .is_none_or(|n| n >= CHECKPOINT_BYTES)
    }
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
        assert_eq!(
            event(FileStatus::FileSyncSkipped {
                reason: "max_file_size_exceeded"
            }),
            json!({"direction":"download", "operation":"upsert", "path":"노트.md", "type":"file_sync_skipped", "reason":"max_file_size_exceeded"})
        );
    }

    #[test]
    fn checkpoints_unknown_and_large_starts_only() {
        for (size, expected) in [
            (None, true),
            (Some(CHECKPOINT_BYTES - 1.), false),
            (Some(CHECKPOINT_BYTES), true),
        ] {
            let log = Transfer::new(Direction::Download, "a", size);
            assert_eq!(log.start("download").checkpoint(), expected);
            assert!(!log.end("download", false).checkpoint());
        }
    }

    #[test]
    fn stages_keep_identity_and_report_size_changes_once() {
        let log = Transfer::new(Direction::Upload, "a", None);
        let start = to_value(log.start("read")).unwrap();
        let id = &start["operationId"];
        assert_eq!(
            start,
            json!({"type":"file_transfer_stage","direction":"upload","operationId":id,"stage":"read","status":"started","path":"a","sizeBytes":null})
        );
        log.observe(12.);
        log.observe(12.);
        let end = to_value(log.end("read", true)).unwrap();
        assert_eq!(end["sizeBytes"], 12.);
        assert!(end.get("path").is_none());
        let next = to_value(log.start("encrypt")).unwrap();
        assert_eq!(next["operationId"], *id);
        assert_eq!(next["path"], "a");
        assert_eq!(next["sizeBytes"], 12.);
        let failed = to_value(log.end("encrypt", false)).unwrap();
        assert_eq!(failed["status"], "failed");
        assert!(failed.get("sizeBytes").is_none());
        assert_ne!(Transfer::new(Direction::Upload, "a", None).id, log.id);
    }
}
