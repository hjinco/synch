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
        let operation = operations::FileOperation::new(self, true);
        self.vault
            .replay(&self.engine.coordinator().unwrap(), &|phase| {
                operation.check(phase)
            })
            .await
    }
    async fn restore(&self, ids: Option<Vec<String>>) -> Result<usize> {
        operations::config::apply(&self.engine.coordinator().unwrap(), *self, ids).await
    }
}
impl<'a> operations::FileHost for &'a Device {
    type Resolver = &'a aliases::Spellings;
    fn operations(&self) -> &operations::Operations {
        &self.engine.core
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
struct Scanner<'a> {
    disk: &'a Disk,
    policy: operations::FileOperation<&'a Device>,
}
impl<'a> reconcile::Scan for Scanner<'a> {
    type Error = String;
    type Local = &'a Disk;
    fn local(&self) -> &Self::Local {
        &self.disk
    }
    fn rules(&self) -> &impl reconcile::ScanRules<String> {
        &self.policy
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    async fn files(
        &self,
        source: reconcile::FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<reconcile::Listed>> {
        let rules = self.disk.identity.as_ref().unwrap().rules.borrow();
        let mut paths: Vec<_> = self
            .disk
            .writer
            .files
            .borrow()
            .keys()
            .filter(|p| !self.disk.spellings.unlisted.borrow().contains(*p))
            .filter(|p| {
                let selection = rules.rules.select(p, false);
                selection.included
                    && selection.managed_config == (source == reconcile::FileSource::Config)
            })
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
                stat: self.disk.stat_for(&path).unwrap(),
                path,
            })
            .collect())
    }
    async fn hidden(&self, path: &str) -> Result<bool> {
        Ok(self.disk.hidden.contains(path))
    }
    async fn lookup(&self, path: &str) -> Result<Option<reconcile::Listed>> {
        let Some(path) = self.disk.indexed_path(path) else {
            return Ok(None);
        };
        Ok(self.disk.stat_for(&path).map(|stat| reconcile::Listed {
            handle: 0,
            path,
            stat,
        }))
    }
    type Budget = ();
    fn budget(&self) {}
    async fn hash(&self, _: &(), file: &reconcile::Listed) -> Result<String> {
        let hash = disk::hash(&self.disk.writer.files.borrow()[&file.path]);
        self.disk.scan_read.wait().await;
        Ok(hash)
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
            .scan(
                self,
                |_, policy| {
                    let disk = self.disk();
                    let options =
                        reconcile::Options::new(true, true, !disk.hidden.is_empty(), None);
                    Ok((options, async move || {
                        Ok(Scanner {
                            disk,
                            policy: policy.clone(),
                        })
                    }))
                },
                |e| e == "stale",
            )
            .await
    }
}

#[test]
fn scan_and_watcher_preserve_the_same_edit_base_and_file_stat() {
    for watcher in [false, true] {
        async {
            let (a, b) = pair();
            a.edit(PATH, "original").await;
            a.push().await.unwrap();
            b.pull(PullMode::Scheduled).await.unwrap();
            let id = b.entry_id(PATH).await;
            b.touch();
            b.disk().put(PATH, "updated");
            if watcher {
                b.notify(PATH, crate::local::events::Change::Modify).await;
            } else {
                (&b).scan().await.unwrap();
            }
            let stat = b.disk().stat_for(PATH).unwrap();
            let state = b.disk().state(&id);
            let local = &state["local"];
            let dirty = &state["dirty"];
            assert_eq!(dirty["op"], "upsert");
            assert_eq!(dirty["baseRevision"], 1);
            assert_eq!(dirty["baseHash"], disk::hash(b"original"));
            assert_eq!(dirty["hash"], disk::hash(b"updated"));
            assert_eq!(local["path"], PATH);
            assert_eq!(local["hash"], dirty["hash"]);
            assert_eq!(local["blobId"], dirty["blobId"]);
            assert_eq!(local["localMtime"].as_f64(), Some(stat.mtime));
            assert_eq!(local["localSize"].as_f64(), Some(stat.size));
            let pending = b.vault.dirty(&id).await.unwrap().unwrap();
            let metadata = b.vault.pending_metadata(&pending).await.unwrap();
            assert_eq!(metadata.path, PATH);
            assert_eq!(metadata.hash, Some(disk::hash(b"updated")));
            b.push().await.unwrap();
            a.pull(PullMode::Scheduled).await.unwrap();
            assert_eq!(a.disk().text(PATH).as_deref(), Some("updated"));
        }
        .now_or_never()
        .unwrap()
    }
}

#[test]
fn mixed_scan_encrypts_both_paths_and_replicates_the_deletion() {
    async {
        let (a, b) = pair();
        a.edit(PATH, "old").await;
        a.push().await.unwrap();
        b.pull(PullMode::Scheduled).await.unwrap();
        let old = b.entry_id(PATH).await;
        b.disk().writer.files.borrow_mut().remove(PATH);
        let new = "Folder/new.md";
        b.edit(new, "new body").await;
        let state = b.disk().state(&old);
        let deleted = &state["local"];
        assert_eq!(deleted["deleted"], true);
        assert_eq!(state["remote"]["revision"], 1);
        for field in ["path", "hash", "blobId", "localMtime", "localSize"] {
            assert_eq!(deleted.get(field), Some(&serde_json::Value::Null));
        }
        assert_eq!(state["dirty"]["op"], "delete");
        for (id, path, hash) in [
            (old, PATH, None),
            (b.entry_id(new).await, new, Some(disk::hash(b"new body"))),
        ] {
            let pending = b.vault.dirty(&id).await.unwrap().unwrap();
            let metadata = b.vault.pending_metadata(&pending).await.unwrap();
            assert_eq!(metadata.path, path);
            assert_eq!(metadata.hash, hash);
        }
        assert_eq!(b.push().await.unwrap().mutations_pushed, 2);
        a.pull(PullMode::Scheduled).await.unwrap();
        assert_eq!(a.disk().text(PATH), None);
        assert_eq!(a.disk().text(new).as_deref(), Some("new body"));
    }
    .now_or_never()
    .unwrap()
}

#[test]
fn scan_setup_cannot_attach_an_old_listing_to_a_new_operation() {
    for reattach in [false, true] {
        crate::test_support::run_ready(async {
            let (a, _) = pair();
            a.disk().put("note.md", "local");
            let error = a
                .engine
                .scan(
                    &&a,
                    |_, policy| {
                        invalidate(&a, reattach);
                        let disk = a.disk();
                        Ok((
                            reconcile::Options::new(true, true, false, None),
                            async move || {
                                Ok(Scanner {
                                    disk,
                                    policy: policy.clone(),
                                })
                            },
                        ))
                    },
                    |_| false,
                )
                .await
                .err()
                .unwrap();
            assert_eq!(
                error,
                if reattach {
                    "store changed"
                } else {
                    "rules changed"
                }
            );
            assert!(a.vault.mutations().await.unwrap().is_empty());
            (&a).scan().await.unwrap();
            assert_eq!(a.vault.mutations().await.unwrap().len(), 1);
        });
    }
}
