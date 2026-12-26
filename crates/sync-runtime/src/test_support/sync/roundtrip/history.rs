//! Restore earlier encrypted commits through the history service, then pull the
//! new revision through the same server and stores as ordinary sync.
use super::*;
use crate::history as h;
use sync_content::Context;

impl h::Errors for &Device {
    type Error = String;
    fn invalid(message: &str) -> String {
        message.into()
    }
}

impl h::Stored for &Device {
    fn tables(&self) -> &impl sync_vault_store::Tables<Error: Into<String>> {
        self.disk().tables()
    }
    async fn rebind(
        &self,
        envelope: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String> {
        self.disk()
            .identity
            .as_ref()
            .unwrap()
            .cipher
            .rebind_metadata(envelope, &source, &target)
            .await
            .map_err(|_| "invalid history metadata".into())
    }
}

impl<'a> h::Sessions for &'a Device {
    type Error = String;
    type Session = &'a Device;
    async fn with_session<T>(
        &self,
        work: impl AsyncFnOnce(Self::Session) -> Result<T>,
    ) -> Result<T> {
        let socket = replica::Server::at_cursor(self.remote.cursor.get());
        self.with_history(&socket, async |_| Box::pin(work(*self)).await)
            .await
    }
}

impl Device {
    fn versions(&self, id: &str, limit: u64) -> h::Page {
        // Each scenario fits on one page. Use the original mutation ID as the
        // version ID so the server can find the exact source envelope.
        let current = self.remote.entries.borrow()[id].revision;
        let mut versions = Vec::new();
        for (key, (row, receipt)) in self.remote.receipts.borrow().iter() {
            let revision = receipt["revision"].as_u64().unwrap();
            if row["entryId"] == id && revision < current {
                versions.push(h::Version {
                    content_ref: None,
                    root_cipher_bytes: None,
                    version_id: key.clone(),
                    source_revision: revision,
                    op: serde_json::from_value(row["op"].clone()).unwrap(),
                    blob_id: row["blobId"].as_str().map(str::to_owned),
                    encrypted_metadata: row["encryptedMetadata"].as_str().unwrap().into(),
                    reason: "manual".into(),
                    captured_at: receipt["cursor"].as_f64().unwrap(),
                });
            }
        }
        versions.sort_by_key(|v| std::cmp::Reverse(v.source_revision));
        assert!(versions.len() <= limit as usize);
        h::Page {
            entry_id: id.into(),
            versions,
            has_more: false,
            next_before: None,
        }
    }
}

impl Remote {
    fn restore(&self, mut row: Value) -> h::Reply {
        let entry_id = row["entryId"].as_str().unwrap().to_owned();
        let version_id = row["versionId"].as_str().unwrap().to_owned();
        let source_revision = {
            let receipts = self.receipts.borrow();
            let (original, receipt) = &receipts[&version_id];
            assert_eq!(original["entryId"], entry_id);
            assert_eq!(original["op"], row["op"]);
            assert_eq!(original["blobId"], row["blobId"]);
            receipt["revision"].as_u64().unwrap()
        };
        row["mutationId"] = json!(format!("restore-{}", self.cursor.get() + 1));
        let reply = self.commit(row);
        match reply["status"].as_str().unwrap() {
            "accepted" => h::Reply::Accepted(h::Confirmation {
                entry_id,
                restored_from_version_id: version_id,
                restored_from_revision: source_revision,
                revision: reply["revision"].as_u64().unwrap(),
            }),
            "rejected" => h::Reply::Rejected {
                entry_id,
                version_id,
                message: reply["code"].as_str().unwrap().into(),
            },
            other => panic!("unexpected restore result {other}"),
        }
    }
}

impl h::Transport for &Device {
    fn protocol(&self) -> std::result::Result<sync_protocol::realtime::SyncProtocol, String> {
        Ok(sync_protocol::realtime::SyncProtocol::V2)
    }
    type Value = Value;
    fn decode<T: serde::de::DeserializeOwned>(value: Value) -> Result<T> {
        serde_json::from_value(value).map_err(|e| e.to_string())
    }
    async fn request(
        &self,
        kind: sync_protocol::realtime::Request,
        payload: &(impl serde::Serialize + ?Sized),
    ) -> Result<Value> {
        use sync_protocol::realtime::{Request as Method, V2Request};
        let row = json!(payload);
        let reply = match kind {
            Method::Versions => {
                assert!(row["before"].is_null());
                return Ok(json!(self.versions(
                    row["entryId"].as_str().unwrap(),
                    row["limit"].as_u64().unwrap()
                )));
            }
            Method::V2(V2Request::Restore) => match self.remote.restore(row) {
                h::Reply::Accepted(reply) => json!(reply),
                h::Reply::Rejected { message, .. } => return Err(message),
            },
            Method::V2(V2Request::RestoreMany) => {
                self.remote
                    .restore_requests
                    .set(self.remote.restore_requests.get() + 1);
                let mut results: Vec<_> = row
                    .as_array()
                    .unwrap()
                    .iter()
                    .cloned()
                    .map(|row| self.remote.restore(row))
                    .collect();
                if self.remote.omit_restore_reply.take() {
                    results.clear();
                }
                json!({"results":results})
            }
            _ => panic!("unexpected request {kind:?}"),
        };
        self.commit_reply().wait().await;
        Ok(reply)
    }
}
impl h::Recovery for &Device {
    async fn pull(&self) -> Result<()> {
        Box::pin(Device::pull(self, PullMode::History)).await
    }
    fn sync_active(&self) -> bool {
        self.engine.session.scheduler.active()
    }
    fn schedule_pull(&self) {
        self.engine
            .session
            .scheduler
            .request_pull(*self)
            .now_or_never()
            .expect("history pull blocked")
            .unwrap()
    }
    fn recovery_error(message: &str, error: String) -> String {
        format!("{message} {error}")
    }
    fn message(error: String) -> String {
        error
    }
}

const NOTE: &str = "기록/note.md";
const OLD: &str = "first line\n원본\n";

fn history(device: &Device) -> h::History<String> {
    h::History::new(device.engine.session.scheduler.watch_store(), |s| s.into())
}
async fn listed(device: &Device) -> Value {
    let page = history(device)
        .list_versions(&device, &device, NOTE.into(), None, 25)
        .await
        .unwrap()
        .unwrap();
    serde_json::to_value(page).unwrap()
}

async fn restore(device: &Device, version: h::Version) -> Result<()> {
    history(device)
        .restore_version(device, &device, NOTE, || Ok((device, version)))
        .await
}

pub(super) async fn restore_deleted(
    device: &Device,
    entries: Vec<h::Entry>,
) -> Result<h::Restored> {
    history(device)
        .restore_entries(device, &device, || Ok((device, entries)))
        .await
}

#[test]
fn selected_version_becomes_a_new_revision_on_both_devices_without_uploading_again() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, OLD).await;
        let id = a.entry_id(NOTE).await;
        let original = a.disk().state(&id)["remote"].clone();
        a.publish(NOTE, "middle").await;
        a.publish(NOTE, "current").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let page = listed(&b).await;
        assert_eq!(page["dirty"], false);
        assert_eq!(page["versions"][0]["sourceRevision"], 2);
        let selected = serde_json::from_value(page["versions"][1].clone()).unwrap();
        let uploads = a.remote.uploads.get();
        restore(&b, selected).await.unwrap();
        assert_eq!(b.cursor(), 4);
        assert_eq!(a.remote.uploads.get(), uploads);
        a.pull(PullMode::Scheduled).await.unwrap();
        for device in [&a, &b] {
            assert_eq!(device.disk().text(NOTE).as_deref(), Some(OLD));
            let state = device.disk().state(&id);
            assert_eq!(state["remote"]["revision"], 4);
            assert_eq!(state["remote"]["blobId"], original["blobId"]);
            assert_eq!(state["remote"]["hash"], original["hash"]);
            assert!(state["dirty"].is_null());
        }
    }
    .now_or_never()
    .expect("restore stalled")
}

#[test]
fn substituting_another_revision_fails_authentication_before_commit() {
    async {
        let (a, b) = pair();
        a.publish(NOTE, OLD).await;
        a.publish(NOTE, "middle").await;
        a.publish(NOTE, "current").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let page = listed(&b).await;
        let mut version: h::Version = serde_json::from_value(page["versions"][0].clone()).unwrap();
        version.encrypted_metadata = page["versions"][1]["encryptedMetadata"]
            .as_str()
            .unwrap()
            .into();
        assert_eq!(
            restore(&b, version).await.unwrap_err(),
            "invalid history metadata"
        );
        assert_eq!(a.remote.cursor.get(), 3);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("current"));
    }
    .now_or_never()
    .expect("restore stalled")
}

async fn edited_after_listing() -> (Device, Device, h::Version) {
    let (a, b) = pair();
    a.publish(NOTE, OLD).await;
    a.publish(NOTE, "current").await;
    b.pull(PullMode::Scheduled).await.unwrap();
    let version = serde_json::from_value(listed(&b).await["versions"][0].clone()).unwrap();
    b.touch();
    b.disk().put(NOTE, "unsynced");
    (a, b, version)
}

#[test]
fn required_scan_blocks_restore_and_keeps_the_edit_uploadable() {
    async {
        let (a, b, version) = edited_after_listing().await;
        b.select(selection::DeviceRules::WithoutPdf);
        assert!(
            restore(&b, version)
                .await
                .unwrap_err()
                .contains("Sync local changes")
        );
        assert_eq!(listed(&b).await["dirty"], true);
        assert_eq!(a.remote.cursor.get(), 2);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("unsynced"));
        b.push().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(NOTE).as_deref(), Some("unsynced"));
    }
    .now_or_never()
    .expect("restore stalled")
}

#[test]
fn restore_pull_preserves_an_edit_the_watcher_has_not_reported() {
    async {
        let (_, b, version) = edited_after_listing().await;
        assert_eq!(listed(&b).await["dirty"], false);
        restore(&b, version).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(OLD));
        assert_eq!(b.copies(), ["unsynced"]);
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.copies(), ["unsynced"]);
    }
    .now_or_never()
    .expect("restore stalled")
}

#[test]
fn deleted_batch_restores_the_accepted_file_and_keeps_a_newer_remote_change() {
    async {
        let (a, b) = pair();
        let other = "other.md";
        a.publish(NOTE, OLD).await;
        a.publish(other, "old").await;
        let id = a.entry_id(NOTE).await;
        let stale = a.entry_id(other).await;
        a.remove(NOTE).await;
        a.remove(other).await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let deleted = |id: &str| h::Entry {
            entry_id: id.into(),
            revision: 2,
        };
        let entries = vec![deleted(&id), deleted(&stale)];
        // The trash view on B is now stale for just the second entry.
        assert_eq!(
            restore_deleted(&a, vec![deleted(&stale)])
                .await
                .unwrap()
                .restored,
            1
        );
        a.publish(other, "newer").await;
        let uploads = a.remote.uploads.get();
        let result = restore_deleted(&b, entries).await.unwrap();
        assert_eq!(
            serde_json::to_value(result).unwrap(),
            json!({"restored":1,"failures":[{"entryId":stale,"message":"stale_revision"}]})
        );
        assert_eq!(a.remote.uploads.get(), uploads);
        a.pull(PullMode::Scheduled).await.unwrap();
        for device in [&a, &b] {
            assert_eq!(device.disk().text(NOTE).as_deref(), Some(OLD));
            assert_eq!(device.disk().text(other).as_deref(), Some("newer"));
            assert_eq!(device.disk().state(&id)["remote"]["revision"], 3);
            assert!(device.vault.mutations().await.unwrap().is_empty());
        }
    }
    .now_or_never()
    .expect("batch restore stalled")
}

#[test]
fn restored_note_reaches_both_a_restarted_replica_and_one_that_missed_deletion() {
    crate::test_support::run_ready(async {
        let [a, mut b, c] = convergence::three();
        a.publish(NOTE, OLD).await;
        let id = a.entry_id(NOTE).await;
        for d in [&b, &c] {
            d.pull(PullMode::Scheduled).await.unwrap();
        }
        a.remove(NOTE).await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE), None);
        c.edit("offline.md", "pending").await;
        let result = restore_deleted(
            &a,
            vec![h::Entry {
                entry_id: id.clone(),
                revision: 2,
            }],
        )
        .await
        .unwrap();
        assert_eq!(result.restored, 1);
        b.disk().fail.write.set(Some(NOTE));
        assert_eq!(
            b.pull(PullMode::Scheduled).await.unwrap_err(),
            "write failed"
        );
        assert_eq!(b.disk().journals.borrow().len(), 1);
        b.restart();
        convergence::converge(
            [&b, &c, &a],
            &[
                (NOTE.into(), OLD.into()),
                ("offline.md".into(), "pending".into()),
            ]
            .into(),
        )
        .await;
        for d in [&a, &b, &c] {
            assert_eq!(d.entry_id(NOTE).await, id);
            assert_eq!(d.disk().state(&id)["remote"]["revision"], 3);
            assert!(d.copies().is_empty());
        }
    });
}

#[test]
fn reattaching_the_same_store_after_remote_commit_requires_a_fresh_pull() {
    crate::test_support::run_ready(async {
        let (a, b) = pair();
        a.publish(NOTE, OLD).await;
        a.publish(NOTE, "current").await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let version = serde_json::from_value(listed(&b).await["versions"][0].clone()).unwrap();
        b.commit_reply().close();
        let mut pending = Box::pin(restore(&b, version));
        assert!(pending.as_mut().now_or_never().is_none());
        assert_eq!(b.remote.cursor.get(), 3);
        let store = b.engine.detach_store().unwrap();
        b.engine.set_store(store, Default::default());
        b.commit_reply().open();
        assert_eq!(
            pending.await.unwrap_err(),
            crate::driver::SESSION_STORE_CHANGED
        );
        assert_eq!(b.cursor(), 2);
        assert_eq!(b.disk().text(NOTE).as_deref(), Some("current"));
        b.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(b.disk().text(NOTE).as_deref(), Some(OLD));
        assert_eq!(b.cursor(), 3);
        assert_eq!(b.remote.cursor.get(), 3);
    });
}

#[test]
fn stale_history_cannot_admit_a_restore_against_a_new_attachment() {
    crate::test_support::run_ready(async {
        let (a, _) = pair();
        let stale = history(&a);
        let store = a.engine.detach_store().unwrap();
        a.engine.set_store(store, Default::default());
        // The replacement needs a scan. An old restore must not start it.
        a.engine.session.invalidate();
        assert!(!a.engine.session.scanned());
        let result = stale
            .restore_version::<&Device>(&a, &&a, NOTE, || panic!("opened replacement store"))
            .await;
        assert_eq!(result.unwrap_err(), crate::driver::SESSION_STORE_CHANGED);
        assert!(!a.engine.session.scanned());
    });
}
