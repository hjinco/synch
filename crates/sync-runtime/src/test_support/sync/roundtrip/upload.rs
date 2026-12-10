use super::*;
use push::payload::{Host, Uploaded};
pub(super) struct Session<'a> {
    pub device: &'a Device,
    pub writer: &'a Disk,
    pub state: coordinator::Coordinator,
    pub vault: String,
    pub policy: operations::FileOperation<&'a Device>,
}
impl sync_platform::Content for &Device {
    type Error = String;
    type Bytes = Vec<u8>;
    type Reservation = ();
    type Transfer = ();
    type Reader = ();
    async fn open_reader(&self) -> std::result::Result<Option<()>, Self::Error> {
        Ok(None)
    }
    async fn hash_stream(&self, _: &(), _: &str, _: f64) -> Result<String> {
        unreachable!()
    }
    fn retain(&self, _: &(), _: f64) -> Result<()> {
        Ok(())
    }
    fn release(&self, _: &()) {}
    async fn read(&self, p: &str) -> Result<Vec<u8>> {
        self.upload_reads.set(self.upload_reads.get() + 1);
        Ok(self.disk().writer.files.borrow()[p].clone())
    }
    async fn hash(&self, b: Vec<u8>) -> Result<(String, Vec<u8>)> {
        Ok((disk::hash(&b), b))
    }
    async fn begin(&self, _: &(), _: &str) -> Result<()> {
        Ok(())
    }
    fn end(&self, _: &(), _: &str, _: bool) -> std::result::Result<(), Self::Error> {
        Ok(())
    }
}
impl Host for &Device {
    type Crypto = TestCrypto;
    fn invalid(m: &str) -> String {
        m.into()
    }
    fn cipher(&self) -> &Cipher<TestCrypto> {
        &self.disk().identity.as_ref().unwrap().cipher
    }
    async fn reserve(&self, _: f64) -> Result<()> {
        Ok(())
    }
    async fn seal_stream(&self, _: &(), _: &str, _: f64, _: &str) -> Result<(String, Vec<u8>)> {
        unreachable!()
    }
    fn observe(&self, _: &(), _: f64) {}
    async fn upload(&self, id: &str, _: &str, b: &Vec<u8>, _: &()) -> Result<Uploaded> {
        self.remote.uploads.set(self.remote.uploads.get() + 1);
        self.remote.upload_gate.wait().await;
        self.live.upload()?;
        self.remote.blobs.borrow_mut().insert(id.into(), b.clone());
        Ok(Uploaded::Ready)
    }
    fn retained(&self, _: &str, _: &str) -> Option<Vec<u8>> {
        None
    }
    fn retain_blob(&self, _: &str, _: &str, _: &Vec<u8>) {}
}
impl push::storage::Backend for Disk {
    type Bytes = Vec<u8>;
    async fn commit_push(
        &self,
        batch: Vec<store::PushWrite>,
        blobs: &[Option<push::storage::MergeBase<Vec<u8>>>],
    ) -> Result<bool> {
        self.tables
            .transact_with(store::Plan::new(Op::CommitPush(batch)), |indices| {
                for &i in indices {
                    let base = blobs[i].as_ref().unwrap();
                    self.host(self)
                        .cache_blob(&base.blob_id, &base.hash, &base.bytes);
                }
            })
    }
    type Error = String;
    fn invalid(m: &str) -> String {
        m.into()
    }
    async fn query<T: serde::de::DeserializeOwned>(&self, q: Query) -> Result<T> {
        store::query(self.tables(), q).await
    }
    async fn run(&self, op: Op) -> Result<bool> {
        store::run(self.tables(), op).await
    }
}
impl coordinator::Store for Disk {
    type Error = String;
    async fn owner(&self, p: &str) -> Result<Option<String>> {
        Ok(
            store::query::<_, Option<crate::mutation::Row>>(
                self.tables(),
                Query::EntryAt(p.into()),
            )
            .await?
            .map(|r| r.entry_id),
        )
    }
    async fn path(&self, id: &str) -> Result<Option<String>> {
        Ok(
            store::query::<_, Option<crate::mutation::Row>>(self.tables(), Query::Entry(id.into()))
                .await?
                .and_then(|r| r.path),
        )
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    fn changed(&self, e: &String) -> bool {
        e == "stale"
    }
}
impl workspace::Files for Disk {
    type Error = String;
    fn device(&self, path: &str) -> Result<bool> {
        Ok(self
            .identity
            .as_ref()
            .unwrap()
            .rules
            .borrow()
            .excludes_upload(path, true))
    }
    async fn excluded(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn hidden(&self, _: &str) -> Result<bool> {
        Ok(false)
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(a == b)
    }
    async fn lookup(&self, p: &str) -> Result<Option<String>> {
        Ok(self.writer.files.borrow().contains_key(p).then(|| p.into()))
    }
    async fn copy(&self, path: &str) -> Result<String> {
        crate::vault::conflict_copy(&self.writer, path, TEST_TIME, "copy", async || {
            Ok(self.writer.files.borrow()[path].clone())
        })
        .await
    }
    fn conflict(&self, id: &str, _: crate::Operation, _: &str, copy: Option<&str>) -> Result<()> {
        self.push_copies
            .borrow_mut()
            .push((id.into(), copy.map(str::to_owned)));
        Ok(())
    }
    fn rejected(&self, _: &push::commit::ServerRejection) -> String {
        "rejected".into()
    }
}
type File<'a> = adapter::File<&'a Device>;
impl<'a> adapter::Host for Session<'a> {
    type Error = String;
    type Uploads = &'a Device;
    type Store = Disk;
    type Owners = Disk;
    type Files = Disk;
    type Writer = &'a Disk;
    fn workspace(&self) -> workspace::Workspace<'_, Disk, Disk, Disk, Self::Writer> {
        workspace::Workspace {
            writer: &self.writer,
            state: &self.state,
            owners: self.writer,
            store: self.writer,
            files: self.writer,
            limit: self.device.live.limit.get().unwrap_or(1_000_000),
        }
    }
    fn uploads(&self) -> &&'a Device {
        &self.device
    }
    fn tracking(&self) -> &push::uploads::Uploads {
        &self.device.engine.core.uploads
    }
    fn vault(&self) -> &str {
        &self.vault
    }
    fn check_hidden(&self) -> bool {
        false
    }
    async fn stat(&self, p: &str) -> Result<Option<Stat>> {
        Ok(self
            .writer
            .stat_for(p)
            .filter(|_| !self.device.size_only.get()))
    }
    async fn file_size(&self, p: &str) -> Result<Option<f64>> {
        if self.device.size_only.get() {
            Ok(self.writer.stat_for(p).map(|s| s.size))
        } else {
            Ok(None)
        }
    }
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<()> {
        Ok(())
    }
    fn started(&self, _: &File<'a>) -> Result<()> {
        Ok(())
    }
    fn failed(&self, _: &File<'a>, _: &str) -> Result<()> {
        Ok(())
    }
    fn completed(&self, _: &File<'a>, _: u64) -> Result<()> {
        Ok(())
    }
    fn interrupted(&self) -> bool {
        self.device.interrupted.get()
    }
    fn memory_waiting(&self) -> bool {
        false
    }
    async fn markers(&self, ids: &[String]) -> Result<Vec<bool>> {
        Ok(self
            .device
            .vault
            .lookup_markers(ids)
            .await?
            .into_iter()
            .map(|m| m.is_some())
            .collect())
    }
    fn delay(&self, _: u32) -> futures_util::future::LocalBoxFuture<'_, ()> {
        Box::pin(std::future::pending())
    }
    async fn reconcile(&self) -> Result<()> {
        self.device.scan().await
    }
    async fn checkpoint(&self, c: u64) -> Result<()> {
        self.device.vault.checkpoint(c).await
    }
    fn stalled(&self) -> String {
        "stalled".into()
    }
    fn check_upload(&self, p: &str) -> Result<()> {
        self.policy.upload(p)
    }
    async fn send(
        &self,
        rows: Vec<Value>,
        dispatch: workspace::Dispatch,
    ) -> Result<Vec<push::commit::Reply>> {
        self.policy.check("push")?;
        dispatch
            .send(self.writer, async || {
                self.device.live.commit()?;
                let remote = &self.device.remote;
                remote.last_batch_size.set(rows.len());
                let mut replies: Vec<_> = rows
                    .into_iter()
                    .map(|r| serde_json::from_value(remote.commit(r)).unwrap())
                    .collect();
                if remote.reverse_replies.get() {
                    replies.reverse();
                }
                remote.reply.wait().await;
                if self.device.live.lose_reply.replace(false) {
                    return Err(live::REPLY_LOST.into());
                }
                Ok(replies)
            })
            .await
    }
    fn forget(&self, _: &str) {}
    async fn progress(&self, _: crate::pull::Progress) -> Result<()> {
        Ok(())
    }
}
