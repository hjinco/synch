use super::*;
use push::payload::{Host, Uploaded};
pub(super) struct Session<'a> {
    pub device: &'a Device,
    pub live: Option<(u64, Rc<replica::Server>)>,
    pub writer: &'a Disk,
    pub state: coordinator::Coordinator,
    pub vault: String,
    pub policy: operations::FileOperation<&'a Device>,
}
impl<'a> sync_platform::Content for &'a Device {
    type Error = String;
    type Bytes = Vec<u8>;
    type Reservation = encrypted::Reservation;
    type Transfer = operations::FileOperation<&'a Device>;
    type Reader = ();
    async fn open_reader(&self) -> std::result::Result<Option<()>, Self::Error> {
        Ok(None)
    }
    async fn hash_stream(&self, _: &(), _: &str, _: f64) -> Result<String> {
        unreachable!()
    }
    fn retain(&self, r: &Self::Reservation, bytes: f64) -> Result<()> {
        r.retain(bytes)
    }
    fn release(&self, r: &Self::Reservation) {
        r.release()
    }
    async fn read(&self, p: &str) -> Result<Vec<u8>> {
        self.reading.wait().await;
        self.upload_reads.set(self.upload_reads.get() + 1);
        let indexed = self.disk().indexed_path(p).ok_or("missing upload")?;
        Ok(self.disk().writer.files.borrow()[&indexed].clone())
    }
    async fn hash(&self, b: Vec<u8>) -> Result<(String, Vec<u8>)> {
        Ok((disk::hash(&b), b))
    }
    async fn begin(&self, _: &Self::Transfer, _: &str) -> Result<()> {
        Ok(())
    }
    fn end(&self, _: &Self::Transfer, _: &str, _: bool) -> std::result::Result<(), Self::Error> {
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
    async fn reserve(&self, bytes: f64) -> Result<Self::Reservation> {
        self.disk().budget().request(bytes).await
    }
    async fn seal_stream(&self, _: &(), _: &str, _: f64, _: &str) -> Result<(String, Vec<u8>)> {
        unreachable!()
    }
    fn observe(&self, _: &Self::Transfer, _: f64) {}
    async fn upload(
        &self,
        id: &str,
        path: &str,
        b: &Vec<u8>,
        policy: &Self::Transfer,
    ) -> Result<Uploaded> {
        policy.upload(path)?;
        self.remote.uploads.set(self.remote.uploads.get() + 1);
        self.remote.upload_gate.wait().await;
        self.live.upload()?;
        self.remote.blobs.borrow_mut().insert(id.into(), b.clone());
        Ok(Uploaded::Ready)
    }
    fn retry_cache(&self) -> &crate::memory::RetryCache<Vec<u8>, String> {
        &self.retry_cache
    }
}
impl push::storage::Backend for Disk {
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
    async fn excluded(&self, path: &str) -> Result<bool> {
        Ok(self.alias(path).await?.excluded())
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.contains(path))
    }
    async fn same(&self, a: &str, b: &str) -> Result<bool> {
        Ok(self.spellings.same(a, b))
    }
    fn supports_aliases(&self) -> bool {
        true
    }
    async fn lookup(&self, p: &str) -> Result<Option<String>> {
        self.spellings.lookup.wait().await;
        // The host may report the requested spelling. Verify ownership separately.
        Ok(self.indexed_path(p).map(|_| p.into()))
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
        !self.writer.hidden.is_empty()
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
    fn transfer(&self, _: &str, _: Option<f64>) -> Result<operations::FileOperation<&'a Device>> {
        Ok(self.policy.clone())
    }
    fn started(&self, _: &File<'a>) -> Result<()> {
        Ok(())
    }
    fn failed(&self, _: &File<'a>, _: &str) -> Result<()> {
        Ok(())
    }
    fn notify_blocked(&self) -> Result<()> {
        self.device.live.notify_blocked()
    }
    fn completed(&self, file: &File<'a>, _: u64) -> Result<()> {
        self.device
            .completed_uploads
            .borrow_mut()
            .push(file.path().into());
        Ok(())
    }
    fn interrupted(&self) -> bool {
        self.device.interrupted.get()
            || self.live.as_ref().is_some_and(|(run, _)| {
                self.device
                    .engine
                    .core
                    .schedule
                    .borrow()
                    .should_yield_push(*run)
            })
    }
    fn memory_waiting(&self) -> bool {
        self.device.disk().budget().pending() != 0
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
                if self
                    .live
                    .as_ref()
                    .is_some_and(|(_, socket)| socket.closed.get() != 0)
                {
                    return Err("closed".into());
                }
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
    async fn progress(&self, _: crate::pull::Progress) -> Result<()> {
        Ok(())
    }
}
