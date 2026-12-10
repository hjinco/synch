//! Exercise config restores against the same encrypted server and store as normal sync.
use super::selection::DeviceRules;
use super::*;
use crate::{blob, rules::PathRules, store::EntryRow, vault};

impl blob::Fetch for Device {
    type Error = String;
    type Bytes = Vec<u8>;
    type Crypto = TestCrypto;
    fn invalid(message: &str) -> String {
        message.into()
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        &self.disk().identity.as_ref().unwrap().cipher
    }
    async fn download(&self, id: &str) -> Result<Vec<u8>> {
        self.vault.downloads.borrow_mut().push(id.into());
        self.download().wait().await;
        self.remote
            .blobs
            .borrow()
            .get(id)
            .cloned()
            .ok_or_else(|| "missing blob".into())
    }
    async fn hash(&self, bytes: Vec<u8>) -> Result<(String, Vec<u8>)> {
        Ok((disk::hash(&bytes), bytes))
    }
}

impl operations::config::Vault for Device {
    type Owners = Disk;
    type Bytes = Vec<u8>;
    fn owners(&self) -> &Disk {
        self.disk()
    }
    fn rules(&self) -> Result<Rc<PathRules>> {
        Ok(self.current_rules()?.rules.clone())
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, query: Query) -> Result<T> {
        store::query(self.disk().tables(), query).await
    }
    async fn download(&self, row: &EntryRow, id: &str) -> Result<blob::Verified<Vec<u8>>> {
        blob::download(self, id, row.hash.as_deref(), "config hash mismatch", true).await
    }
    fn event_gate(&self) -> Result<&crate::local::events::EventGate> {
        Ok(&self.disk().gate)
    }
    async fn remove(&self, path: &str) -> Result<()> {
        vault::remove(&self.disk().writer, path).await.map(drop)
    }
    async fn create(&self, path: &str, bytes: &Vec<u8>) -> Result<bool> {
        vault::create(
            &self.disk().writer,
            path,
            bytes,
            &crate::mutation::Writer::uuid(&self.disk())?,
        )
        .await
    }
    async fn write(&self, path: &str, bytes: &Vec<u8>) -> Result<()> {
        vault::write(&self.disk().writer, path, bytes).await
    }
    async fn commit(&self, entry: EntryRow, ciphertext: Option<Vec<u8>>) -> Result<()> {
        let base = ciphertext.map(|bytes| {
            (
                entry.blob_id.clone().unwrap(),
                entry.hash.clone().unwrap(),
                bytes,
            )
        });
        let plan = store::Plan::new(Op::Upsert {
            entry,
            local_path: None,
            with_blob: base.is_some(),
        });
        let saved = self.disk().tables().transact_with(plan, |indices| {
            for &index in indices {
                assert_eq!(index, 0);
                let (id, hash, bytes) = base.as_ref().unwrap();
                self.disk().host(()).cache_blob(id, hash, bytes);
            }
        })?;
        if !saved {
            return Err("config commit failed".into());
        }
        Ok(())
    }
}

const APP: &str = ".obsidian/app.json";
const REMOTE: &str = r#"{"theme":"remote"}"#;
const LOCAL: &str = r#"{"theme":"local"}"#;

async fn reapply(device: &Device) -> Result<usize> {
    device
        .engine
        .core
        .reapply(&device, || panic!("unexpected retry"))
        .await
}

async fn published() -> (Device, Device, String) {
    let (a, b) = pair();
    a.select(DeviceRules::WithConfig);
    a.publish(APP, REMOTE).await;
    let id = a.entry_id(APP).await;
    (a, b, id)
}

async fn canceled() -> (Device, Device, String) {
    let (a, b, id) = published().await;
    b.select(DeviceRules::WithConfig);
    b.pull(PullMode::Scheduled).await.unwrap();
    b.remove(APP).await;
    assert_eq!(b.disk().state(&id)["dirty"]["op"], "delete");
    b.select(DeviceRules::RegularFiles);
    (&b).scan().await.unwrap();
    assert!(b.vault.mutations().await.unwrap().is_empty());
    (a, b, id)
}

#[test]
fn reenable_after_canceled_delete_restores_only_if_still_missing() {
    for recreated in [false, true] {
        async {
            let (a, b, id) = canceled().await;
            b.select(DeviceRules::WithConfig);
            b.download().close();
            let mut restore = Box::pin(reapply(&b));
            assert!(restore.as_mut().now_or_never().is_none());
            if recreated {
                b.disk().put(APP, LOCAL);
            }
            b.download().open();
            assert_eq!(restore.await.unwrap(), usize::from(!recreated));
            (&b).scan().await.unwrap();
            if recreated {
                assert_eq!(b.disk().text(APP).as_deref(), Some(LOCAL));
                let state = b.disk().state(&id);
                assert_eq!(state["dirty"]["op"], "upsert");
                assert_eq!(state["dirty"]["baseRevision"], 1);
                assert_eq!(state["dirty"]["hash"], disk::hash(LOCAL.as_bytes()));
                b.push().await.unwrap();
                a.pull(PullMode::Scheduled).await.unwrap();
                assert_eq!(a.disk().text(APP).as_deref(), Some(LOCAL));
            } else {
                assert_eq!(b.disk().text(APP).as_deref(), Some(REMOTE));
                assert!(b.vault.mutations().await.unwrap().is_empty());
            }
        }
        .now_or_never()
        .expect("restore stalled")
    }
}

#[test]
fn skipped_config_rechecks_live_rules_before_installing_or_caching() {
    async {
        let (_, b, id) = published().await;
        b.pull(PullMode::Scheduled).await.unwrap();
        let state = b.disk().state(&id);
        let blob = state["remote"]["blobId"].as_str().unwrap();
        assert_eq!(b.disk().text(APP), None);
        b.disk().put(APP, LOCAL);
        b.select(DeviceRules::WithConfig);
        b.download().close();
        let mut restore = Box::pin(reapply(&b));
        assert!(restore.as_mut().now_or_never().is_none());
        b.replace_rules(DeviceRules::WithoutMainSettings);
        b.download().open();
        assert_eq!(restore.await.unwrap(), 0);
        assert_eq!(b.disk().text(APP).as_deref(), Some(LOCAL));
        assert!(!b.disk().cached.borrow().contains_key(blob));
        assert_eq!(b.disk().state(&id), state);
        b.select(DeviceRules::WithConfig);
        assert_eq!(reapply(&b).await.unwrap(), 1);
        (&b).scan().await.unwrap();
        assert_eq!(b.disk().text(APP).as_deref(), Some(REMOTE));
        assert_eq!(
            b.disk().cached.borrow()[blob].1,
            b.remote.blobs.borrow()[blob]
        );
        assert!(b.vault.mutations().await.unwrap().is_empty());
        let restored = b.disk().state(&id);
        assert_eq!(restored["remote"]["revision"], 1);
        assert_eq!(restored["local"]["path"], APP);
        assert_eq!(restored["local"]["blobId"], blob);
        assert_eq!(restored["local"]["hash"], disk::hash(REMOTE.as_bytes()));
        assert_eq!(restored["local"]["deleted"], false);
    }
    .now_or_never()
    .expect("restore stalled")
}

#[test]
fn disabling_main_settings_during_the_delete_check_keeps_the_remote_file() {
    async {
        let (a, b, id) = published().await;
        b.select(DeviceRules::WithConfig);
        b.pull(PullMode::Scheduled).await.unwrap();
        b.remove(APP).await;
        assert_eq!(b.disk().state(&id)["dirty"]["op"], "delete");
        b.start_connected().await.unwrap();
        let lookup = &b.disk().spellings.lookup;
        lookup.close();
        let mut push = Box::pin(b.engine.core.sync_now(&b));
        assert!(push.as_mut().now_or_never().is_none());
        b.replace_rules(DeviceRules::WithoutMainSettings);
        lookup.open();
        assert!(!push.await.unwrap());
        assert_eq!(b.remote.cursor.get(), 1);
        (&b).scan().await.unwrap();
        assert!(b.vault.mutations().await.unwrap().is_empty());
        let state = b.disk().state(&id);
        assert_eq!(state["remote"]["revision"], 1);
        assert_eq!(state["remote"]["deleted"], false);
        b.sync().await.unwrap();
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(APP).as_deref(), Some(REMOTE));
    }
    .now_or_never()
    .expect("delete stalled")
}

#[test]
fn failed_restore_retries_without_a_new_remote_revision_live_or_after_restart() {
    for restart in [false, true] {
        async {
            let (_, mut b, id) = canceled().await;
            if !restart {
                b.start_connected().await.unwrap();
            }
            b.select(DeviceRules::WithConfig);
            assert!(b.vault.markers.borrow().is_empty());
            assert_eq!(b.cursor(), b.remote.cursor.get());
            let state = b.disk().state(&id);
            let blob = state["remote"]["blobId"].as_str().unwrap();
            let bytes = b.remote.blobs.borrow_mut().remove(blob).unwrap();
            b.vault.downloads.borrow_mut().clear();
            // The JS host schedules the requested pull on the next turn.
            let mut requested = None;
            let result = b
                .engine
                .core
                .reapply(&&b, || {
                    requested = Some(b.engine.core.request_pull(&b));
                    Ok(())
                })
                .await;
            assert_eq!(result.unwrap_err(), "missing blob");
            assert_eq!(b.disk().text(APP), None);
            b.remote.blobs.borrow_mut().insert(blob.into(), bytes);
            requested
                .expect("failed restore should schedule a pull")
                .await
                .unwrap();
            if restart {
                assert_eq!(b.disk().text(APP), None);
                b.restart();
                assert!(!b.engine.core.pending_config(&&b).unwrap());
                (&b).scan().await.unwrap();
                assert!(b.engine.core.pending_config(&&b).unwrap());
                b.start_connected().await.unwrap();
            }
            b.engine.core.flush_and_wait(&b).await.unwrap();
            assert_eq!(b.vault.downloads.borrow().as_slice(), [blob, blob]);
            assert_eq!(b.cursor(), 1);
            assert_eq!(b.disk().text(APP).as_deref(), Some(REMOTE));
            assert!(b.vault.mutations().await.unwrap().is_empty());
            assert!(!b.engine.core.pending_config(&&b).unwrap());
        }
        .now_or_never()
        .expect("retry stalled")
    }
}
