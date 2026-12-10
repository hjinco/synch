use super::*;
impl Runtime for &Device {
    type Error = String;
    fn current_rules(&self) -> Result<Rc<operations::FileSelection>> {
        Ok(self
            .disk()
            .identity
            .as_ref()
            .unwrap()
            .rules
            .borrow()
            .clone())
    }
    fn changed(&self) -> String {
        "rules changed".into()
    }
    fn store_changed(&self, _: &str) -> String {
        "store changed".into()
    }
    async fn scan(&self) -> Result<()> {
        operations::LocalHost::queue_scan(*self)?.await.map(drop)
    }
    async fn recover(&self) -> Result<()> {
        Ok(())
    }
    async fn restore(&self, _: Option<Vec<String>>) -> Result<usize> {
        unreachable!()
    }
}
impl<'a> operations::FileHost for &'a Device {
    type Resolver = &'a aliases::Spellings;
    fn operations(&self) -> &operations::Operations {
        &self.engine.core
    }
    fn fold(path: &str) -> String {
        aliases::fold(path)
    }
    fn resolver(&self) -> Option<Self::Resolver> {
        Some(&self.disk().spellings)
    }
    async fn resolve(paths: Self::Resolver, path: &str) -> Result<String> {
        paths.resolve(path).await
    }
}
impl Disk {
    pub(super) fn stat_for(&self, path: &str) -> Option<Stat> {
        let indexed = self.indexed_path(path)?;
        self.writer.files.borrow().get(&indexed).map(|b| Stat {
            mtime: self.identity.as_ref().unwrap().modified.get().into(),
            size: b.len() as f64,
        })
    }
}
impl reconcile::Scan for &Disk {
    fn stale(&self) -> String {
        "stale".into()
    }
    async fn files(
        &self,
        source: reconcile::FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<reconcile::Listed>> {
        if source == reconcile::FileSource::Config {
            return Ok(vec![]);
        }
        let mut paths: Vec<_> = self
            .writer
            .files
            .borrow()
            .keys()
            .filter(|p| !self.spellings.unlisted.borrow().contains(*p))
            .filter(|p| self.selection(p, false).unwrap().included)
            .cloned()
            .collect();
        paths.sort();
        Ok(paths
            .into_iter()
            .enumerate()
            .skip(offset)
            .take(count)
            .map(|(handle, path)| reconcile::Listed {
                handle,
                stat: self.stat_for(&path).unwrap(),
                path,
            })
            .collect())
    }
    async fn entries(&self) -> Result<Vec<reconcile::Entry>> {
        store::query(self.tables(), Query::ReconcileStates).await
    }
    fn included(&self, path: &str) -> Result<bool> {
        Ok(self.selection(path, false).unwrap().included)
    }
    fn device(&self, path: &str) -> Result<bool> {
        Ok(self.selection(path, false).unwrap().excluded_by_device)
    }
    fn fold(&self, p: &str) -> Result<String> {
        Ok(aliases::fold(p))
    }
    async fn excluded_alias(&self, path: &str) -> Result<Option<crate::rules::Exclusion>> {
        self.alias(path).await.map(Some)
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.hidden.contains(path))
    }
    async fn lookup(&self, path: &str) -> Result<Option<reconcile::Listed>> {
        let Some(path) = self.indexed_path(path) else {
            return Ok(None);
        };
        Ok(self.stat_for(&path).map(|stat| reconcile::Listed {
            handle: 0,
            path,
            stat,
        }))
    }
    type Budget = ();
    fn budget(&self) {}
    async fn hash(&self, _: &(), file: &reconcile::Listed) -> Result<String> {
        let hash = disk::hash(&self.writer.files.borrow()[&file.path]);
        self.scan_read.wait().await;
        Ok(hash)
    }
    type Batch = Vec<store::Reconcile>;
    fn prepare(&self, updates: &[crate::mutation::Update]) -> Result<Self::Batch> {
        updates
            .iter()
            .map(|u| store::Reconcile::try_from(u).map_err(|_| "invalid update".into()))
            .collect()
    }
    async fn clear_local(&self, id: &str) -> Result<()> {
        store::run(self.tables(), Op::ClearLocal(id.into()))
            .await
            .map(drop)
    }
    async fn apply_batch(&self, batch: Self::Batch) -> Result<()> {
        store::run(self.tables(), Op::Reconcile(batch))
            .await
            .map(drop)
    }
}

impl operations::LocalHost for &Device {
    fn invalid(message: &'static str) -> String {
        message.into()
    }
    async fn local_activity<T>(&self, work: impl AsyncFnOnce() -> Result<T>) -> Result<T> {
        work().await
    }
    fn scanning(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn deleted(&self, _: Vec<String>) -> Result<()> {
        Ok(())
    }
    async fn scan_files(&self) -> Result<reconcile::Summary> {
        self.engine
            .core
            .reconcile(
                &self.engine.coordinator().unwrap(),
                reconcile::Options::new(true, true, !self.disk().hidden.is_empty(), None),
                || "rules changed".into(),
                || "store changed".into(),
                async || Ok(self.disk()),
                |e| e == "stale",
            )
            .await
    }
}
