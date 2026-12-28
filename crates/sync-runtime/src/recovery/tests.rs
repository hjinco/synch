mod decisions;
use super::*;
use crate::local_fixture::*;
use crate::test_support::run_immediate;
use serde::Deserialize;
use serde_json::json;
use std::cell::Cell;
use sync_core::journal::{DownloadMetadata, MergeMetadata};
use sync_vault_store::{Row, Update};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Fixture {
    remote_revision: Option<u64>,
    remote_blob_id: Option<String>,
    local: Option<Local>,
    pending: Option<Pending>,
}

#[derive(Deserialize)]
struct Local {
    path: Option<String>,
    hash: Option<String>,
    deleted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Pending {
    mutation_id: String,
    op: sync_content::Operation,
    base_revision: u64,
    base_blob_id: Option<String>,
    hash: Option<String>,
}

#[derive(Deserialize)]
#[serde(remote = "DownloadMetadata", rename_all = "camelCase")]
struct DownloadFields {
    installed_path: String,
    revision: u64,
    pending_mutation_id: Option<String>,
    source_hash: Option<String>,
    target_hash: String,
    restore_previous: Option<bool>,
}

#[derive(Deserialize)]
#[serde(remote = "MergeMetadata", rename_all = "camelCase")]
struct MergeFields {
    path: String,
    revision: u64,
    base_blob_id: String,
    source_mutation_id: String,
    source_hash: String,
    merged_hash: String,
    installed: bool,
    keep_source: bool,
    staged: bool,
}

impl From<Fixture> for EntryState {
    fn from(value: Fixture) -> Self {
        Self {
            remote_revision: value.remote_revision,
            remote_blob_id: value.remote_blob_id,
            pending: value.pending.map(|p| sync_core::journal::Pending {
                mutation_id: p.mutation_id,
                upsert: p.op == sync_content::Operation::Upsert,
                base_revision: p.base_revision,
                base_blob_id: p.base_blob_id,
                hash: p.hash,
            }),
            local: value.local.map(|l| sync_core::journal::Local {
                path: l.path,
                hash: l.hash,
                deleted: l.deleted,
            }),
        }
    }
}

/// Decode the metadata fixtures into the same decisions used by journal replay.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(flatten)]
    entries: Fixture,
    intent: Intent,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum Intent {
    Download(#[serde(with = "DownloadFields")] DownloadMetadata),
    Merge(#[serde(with = "MergeFields")] MergeMetadata),
}

enum Recovery {
    Done,
    Download(Download),
    Merge(Merge),
}

impl Snapshot {
    fn start(self) -> Recovery {
        match self.intent {
            Intent::Download(intent) => EntryState::from(self.entries)
                .download(intent)
                .map_or(Recovery::Done, Recovery::Download),
            Intent::Merge(intent) => EntryState::from(self.entries)
                .merge(intent)
                .map_or(Recovery::Done, Recovery::Merge),
        }
    }
}

#[derive(Default)]
struct Journal {
    log: Log,
    excluded: bool,
    repair: bool,
    binary: bool,
    hash: Cell<Option<&'static str>>,
    after_copy: Option<&'static str>,
}
impl Logged for Journal {
    fn log(&self) -> &Log {
        &self.log
    }
}
impl JournalWrite for Journal {
    async fn backup(&self, _: &str) -> Result<()> {
        self.log.call("backup");
        Ok(())
    }
    async fn replace_disk(&self, _: &str) -> Result<()> {
        self.log.call("replace");
        Ok(())
    }
    async fn journal_excluded(&self, _: &str) -> Result<bool> {
        Ok(self.excluded)
    }
    async fn save_remote(&self) -> Result<()> {
        self.log.call("remote");
        Ok(())
    }
    async fn save_update(&self, u: Update) -> Result<()> {
        self.log.call("queue");
        self.log.save(&u);
        Ok(())
    }
    async fn installed(&self, _: &str) -> Result<()> {
        self.log.call("installed");
        Ok(())
    }
    async fn notify(&self) -> Result<()> {
        self.log.call("notify");
        Ok(())
    }
}
impl DownloadIo for Journal {
    async fn disk(&self, _: &str) -> Result<Option<String>> {
        self.log.call("disk");
        Ok(self.hash.get().map(str::to_owned))
    }
    async fn moved(&self) -> Result<bool> {
        Ok(false)
    }
    async fn other_owner(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn inspect(&self, _: &str, _: bool, check: bool) -> Result<Repair> {
        self.log.call(if check { "check" } else { "inspect" });
        Ok(if self.binary {
            Repair::Create
        } else if self.repair {
            Repair::CompareText
        } else {
            Repair::IndependentEdit
        })
    }
    async fn displace(&self, _: &str, _: bool) -> Result<()> {
        self.log.call("move");
        Ok(())
    }
    async fn create_disk(&self, _: &str) -> Result<()> {
        self.log.call("create");
        Ok(())
    }
    async fn discard_stage(&self) -> Result<()> {
        self.log.call("discard");
        Ok(())
    }
    async fn cache(&self) -> Result<()> {
        self.log.call("cache");
        Ok(())
    }
    async fn clear(&self) -> Result<()> {
        self.log.call("clear");
        Ok(())
    }
}
impl MergeIo for Journal {
    async fn source(&self, path: &str) -> Result<Option<String>> {
        self.disk(path).await
    }
    async fn copy(&self) -> Result<bool> {
        self.log.call("copy");
        self.hash.set(self.after_copy);
        Ok(true)
    }
    async fn partial_merge(&self, partial: bool) -> Result<bool> {
        assert!(partial);
        self.log.call("repair");
        Ok(self.repair)
    }
    async fn mark_installed(&self) -> Result<()> {
        self.log.call("mark");
        Ok(())
    }
    async fn commit_merge(&self) -> Result<()> {
        self.log.call("commit");
        Ok(())
    }
}
fn base() -> Row {
    row("a", "a.md", Some(3))
}
impl Journal {
    fn replay_download(&self, path: &str) -> Result<ReplayOutcome> {
        let snapshot: Snapshot = serde_json::from_value(json!({
            "remoteRevision": 2,
            "local": {"path": path, "deleted": false},
            "pending": {"mutationId": "new", "op": "upsert", "baseRevision": 2, "hash": "old"},
            "intent": {
                "kind": "download", "installedPath": "a.md", "revision": 3,
                "sourceHash": "old", "targetHash": "same"
            }
        }))
        .unwrap();
        let Recovery::Download(run) = snapshot.start() else {
            panic!("expected download")
        };
        run_immediate(replay_download(self, &base(), run))
    }

    fn replay_merge(&self) -> Result<ReplayOutcome> {
        let snapshot: Snapshot = serde_json::from_value(json!({
            "remoteRevision": 2,
            "pending": {"mutationId": "original", "op": "upsert", "baseRevision": 2, "hash": "old"},
            "intent": {
                "kind": "merge", "path": "a.md", "revision": 3, "baseBlobId": "blob-a",
                "sourceMutationId": "original", "sourceHash": "old", "mergedHash": "merged",
                "installed": false, "staged": true, "keepSource": false
            }
        }))
        .unwrap();
        let Recovery::Merge(run) = snapshot.start() else {
            panic!("expected merge")
        };
        run_immediate(replay_merge(self, &base(), run))
    }
}

#[test]
fn renamed_download_queues_repaired_content_against_incoming_revision() {
    let io = Journal {
        hash: Cell::new(Some("old")),
        repair: true,
        ..Default::default()
    };
    assert_eq!(io.replay_download("b.md"), Ok(ReplayOutcome::Resolved));
    assert_eq!(
        *io.log.calls.borrow(),
        [
            "disk", "inspect", "replace", "cache", "remote", "queue", "notify"
        ]
    );
    let u = &io.log.updates.borrow()[0];
    assert_eq!(u["local"]["path"], "b.md");
    assert_eq!(u["dirty"]["baseRevision"], 3);
    assert_eq!(u["dirty"]["blobId"], "blob-a");
    assert_eq!(u["requireBaseBlob"], true);
}
#[test]
fn binary_repair_moves_the_live_file_before_creation_and_discards_stage_last() {
    let io = Journal {
        hash: Cell::new(Some("old")),
        binary: true,
        ..Default::default()
    };
    assert_eq!(io.replay_download("b.md"), Ok(ReplayOutcome::Resolved));
    assert_eq!(
        &io.log.calls.borrow()[..5],
        ["disk", "inspect", "move", "create", "discard"]
    );
}
#[test]
fn excluded_rename_keeps_the_journal_without_touching_disk() {
    let io = Journal {
        excluded: true,
        ..Default::default()
    };
    assert_eq!(io.replay_download("b.md"), Ok(ReplayOutcome::Deferred));
    assert!(io.log.calls.borrow().is_empty());
}
#[test]
fn independent_save_stops_download_replay_before_install_or_cleanup_of_dirty_state() {
    let io = Journal {
        hash: Cell::new(Some("edit")),
        ..Default::default()
    };
    assert_eq!(io.replay_download("a.md"), Ok(ReplayOutcome::Resolved));
    assert_eq!(*io.log.calls.borrow(), ["disk", "check"]);
}
#[test]
fn failed_rebase_never_clears_or_notifies() {
    let io = Journal {
        hash: Cell::new(Some("old")),
        repair: true,
        ..Default::default()
    };
    io.log.fail.set(true);
    assert_eq!(io.replay_download("b.md"), Err("locked"));
    assert_eq!(io.log.calls.borrow().last().unwrap(), "remote");
}
#[test]
fn preserve_rechecks_disk_after_copy_including_a_concurrent_deletion() {
    for latest in [None, Some("edit"), Some("same")] {
        let io = Journal {
            hash: Cell::new(Some("old")),
            after_copy: latest,
            ..Default::default()
        };
        assert!(
            run_immediate(preserve(&io, &base(), "a.md", "merged", Some("old".into()))).unwrap()
        );
        if latest == Some("same") {
            assert_eq!(*io.log.calls.borrow(), ["copy", "disk", "installed"]);
        } else {
            assert_eq!(*io.log.calls.borrow(), ["copy", "disk", "remote", "queue"]);
            let u = &io.log.updates.borrow()[0];
            assert_eq!(u["dirty"]["hash"], json!(latest));
            assert_eq!(u["local"]["deleted"], latest.is_none());
        }
    }
}
#[test]
fn repaired_merge_is_marked_before_commit_otherwise_rebase_the_live_edit() {
    for repair in [false, true] {
        let io = Journal {
            hash: Cell::new(Some("edit")),
            repair,
            ..Default::default()
        };
        assert_eq!(io.replay_merge(), Ok(ReplayOutcome::Resolved));
        let expected = if repair {
            vec![
                "disk", "repair", "backup", "replace", "mark", "commit", "notify",
            ]
        } else {
            vec![
                "disk", "repair", "copy", "disk", "remote", "queue", "notify",
            ]
        };
        assert_eq!(*io.log.calls.borrow(), expected);
    }
}
