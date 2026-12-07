use super::*;
use crate::{
    local_fixture::*,
    mutation::{Row, Update},
};
use futures_util::FutureExt;
use serde_json::json;
use std::cell::Cell;

#[derive(Default)]
struct Journal {
    log: Log,
    excluded: bool,
    repair: bool,
    hash: Cell<Option<&'static str>>,
    after_copy: Option<&'static str>,
}
impl Logged for Journal {
    fn log(&self) -> &Log {
        &self.log
    }
}
impl JournalWrite for Journal {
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
    async fn repair(&self, _: &str, _: bool, write: Write) -> Result<bool> {
        self.log.call(&format!("{write:?}"));
        Ok(self.repair)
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
    async fn repair_merge(&self, partial: bool) -> Result<bool> {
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
fn download(renamed: bool) -> Snapshot {
    serde_json::from_value(json!({"remoteRevision":2,"local":{"path":if renamed{"b.md"}else{"a.md"},"deleted":false},
        "pending":{"mutationId":"new","op":"upsert","baseRevision":2,"hash":"old"},
        "intent":{"kind":"download","installedPath":"a.md","revision":3,"sourceHash":"old","targetHash":"same"}})).unwrap()
}
#[test]
fn renamed_download_queues_repaired_content_against_incoming_revision() {
    let io = Journal {
        hash: Cell::new(Some("old")),
        repair: true,
        ..Default::default()
    };
    assert!(
        replay_download(&io, &base(), download(true))
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(
        *io.log.calls.borrow(),
        [
            "disk",
            "ReplaceRenamedSource",
            "cache",
            "remote",
            "queue",
            "notify"
        ]
    );
    let u = &io.log.updates.borrow()[0];
    assert_eq!(u["local"]["path"], "b.md");
    assert_eq!(u["dirty"]["baseRevision"], 3);
    assert_eq!(u["dirty"]["blobId"], "blob-a");
    assert_eq!(u["requireBaseBlob"], true);
}
#[test]
fn excluded_rename_keeps_the_journal_without_touching_disk() {
    let io = Journal {
        excluded: true,
        ..Default::default()
    };
    assert!(
        !replay_download(&io, &base(), download(true))
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert!(io.log.calls.borrow().is_empty());
}
#[test]
fn independent_save_stops_download_replay_before_install_or_cleanup_of_dirty_state() {
    let io = Journal {
        hash: Cell::new(Some("edit")),
        ..Default::default()
    };
    assert!(
        replay_download(&io, &base(), download(false))
            .now_or_never()
            .unwrap()
            .unwrap()
    );
    assert_eq!(*io.log.calls.borrow(), ["disk", "VerifyPartial"]);
}
#[test]
fn failed_rebase_never_clears_or_notifies() {
    let io = Journal {
        hash: Cell::new(Some("old")),
        repair: true,
        ..Default::default()
    };
    io.log.fail.set(true);
    assert_eq!(
        replay_download(&io, &base(), download(true))
            .now_or_never()
            .unwrap(),
        Err("locked")
    );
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
            preserve(&io, &base(), "a.md", "merged")
                .now_or_never()
                .unwrap()
                .unwrap()
        );
        if latest == Some("same") {
            assert_eq!(
                *io.log.calls.borrow(),
                ["disk", "copy", "disk", "installed"]
            );
        } else {
            assert_eq!(
                *io.log.calls.borrow(),
                ["disk", "copy", "disk", "remote", "queue"]
            );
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
        let snapshot=serde_json::from_value(json!({"remoteRevision":2,
            "pending":{"mutationId":"original","op":"upsert","baseRevision":2,"hash":"old"},
            "intent":{"kind":"merge","path":"a.md","revision":3,"baseBlobId":"blob-a","sourceMutationId":"original","sourceHash":"old","mergedHash":"merged","installed":false,"staged":true,"keepSource":false}})).unwrap();
        assert!(
            replay_merge(&io, &base(), snapshot)
                .now_or_never()
                .unwrap()
                .unwrap()
        );
        let expected = if repair {
            ["disk", "repair", "mark", "commit", "notify"]
        } else {
            ["disk", "repair", "remote", "queue", "notify"]
        };
        assert_eq!(*io.log.calls.borrow(), expected);
    }
}
