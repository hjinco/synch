use super::*;
use crate::{
    local::{Paths, events::Events},
    reconcile::{self, FileSource, Listed, Scan, ScanRules},
    rules::Exclusion,
};
use sync_vault_store::read;

impl Paths for Local<'_> {
    async fn same(&self, a: &str, b: &str) -> Result<bool, String> {
        Ok(a == b)
    }
    async fn decrypt(&self, p: &sync_vault_store::Pending) -> Result<String, String> {
        self.0
            .cipher()
            .decrypt_metadata(&p.encrypted_metadata, &p.context().unwrap())
            .await
            .map(|m| m.path)
            .map_err(|e| e.into_host(str::to_string))
    }
}

impl Events for Local<'_> {
    fn protect_legacy(&self) -> bool {
        !self.0.0.v2.get()
    }
    async fn local_at(&self, path: &str) -> Result<Option<Row>, String> {
        store::local_at(&self.0.0.tables, path).await
    }
    async fn query<Q: read::Read>(&self, q: Q) -> Result<Q::Output, String> {
        store::query(&self.0.0.tables, q).await
    }
    async fn commit(&self, op: Op) -> Result<(), String> {
        assert!(store::run(&self.0.0.tables, op).await?);
        Ok(())
    }
}
impl ScanRules<String> for Local<'_> {
    fn included(&self, _: &str) -> Result<bool, String> {
        Ok(true)
    }
    fn device(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    async fn excluded_alias(&self, path: &str) -> Result<Exclusion, String> {
        self.0.exclusion(path).await
    }
}
impl Scan for Local<'_> {
    async fn upload_vault(&self) -> Result<Option<Id>, String> {
        Ok(Some(self.0.blocks().vault))
    }

    type Error = String;
    type Local = Self;
    fn local(&self) -> &Self {
        self
    }
    fn stale(&self) -> String {
        "stale".into()
    }
    fn file_count(&self, source: FileSource) -> Result<usize, String> {
        Ok(if source == FileSource::Config {
            0
        } else {
            self.0.writer().files.borrow().len()
        })
    }
    async fn files(
        &self,
        source: FileSource,
        offset: usize,
        count: usize,
    ) -> Result<Vec<Listed>, String> {
        if source == FileSource::Config {
            return Ok(vec![]);
        }
        Ok(self
            .0
            .writer()
            .files
            .borrow()
            .iter()
            .enumerate()
            .skip(offset)
            .take(count)
            .map(|(handle, (path, data))| Listed {
                handle,
                path: path.clone(),
                stat: sync_vault_store::Stat {
                    mtime: 99.,
                    size: data.len() as f64,
                },
            })
            .collect())
    }
    async fn hidden(&self, _: &str) -> Result<bool, String> {
        Ok(false)
    }
    async fn lookup(&self, path: &str) -> Result<Option<Listed>, String> {
        Ok(self
            .files(FileSource::Vault, 0, self.file_count(FileSource::Vault)?)
            .await?
            .into_iter()
            .find(|f| f.path.eq_ignore_ascii_case(path)))
    }
    type Budget = ();
    fn budget(&self) {}
    async fn hash(&self, _: &(), file: &Listed) -> Result<String, String> {
        self.0.local_hash(&file.path).await
    }
}

pub(super) fn scan(client: &Client) {
    block_on(rescan(client)).unwrap();
}

pub(super) async fn rescan(client: &Client) -> Result<(), String> {
    let local = Local(client);
    reconcile::attempt(
        &local,
        &local,
        reconcile::Options::new(false, false, false, None),
        client.0.coordinator.watch(),
        || Ok(()),
        || {},
    )
    .await
    .map(drop)
}

#[test]
fn a_save_after_undoing_a_rename_updates_the_original_entry() {
    use crate::test_support::faults::Point;
    for interrupted in [false, true] {
        let (_, first) = super::changes::pair();
        let server = &first.0.server;
        let moved = "moved.md";
        first.change(Some((moved, b"edited")));
        if interrupted {
            first.0.tables.faults.fail(Point::BeforeEntryCommit, 3);
            assert!(block_on(first.queue().push(vec![], || false)).is_err());
            assert!(first.state().sending());
        }
        let client = super::stale::restart(&first);
        client.writer().files.borrow_mut().remove(moved);
        client.write(b"later save");
        scan(&client);
        if interrupted {
            assert_eq!(client.state(), first.state());
            assert_eq!(
                block_on(client.queue().push(vec![], || false))
                    .err()
                    .as_deref(),
                Some("Upload source changed")
            );
            assert!(server.cancelled.get());
            scan(&client);
        }
        let local = block_on(store::local_at(&client.0.tables, PATH))
            .unwrap()
            .unwrap();
        assert_eq!(local.entry_id, id(2).to_string());
        assert_eq!(
            local.hash,
            Some(digest(&FileDigest::of(b"later save").sha256))
        );
        assert!(
            block_on(store::local_at(&client.0.tables, moved))
                .unwrap()
                .is_none()
        );
        let result = block_on(client.queue().push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, 1);
        assert_eq!(server.commit.borrow()["entryId"], local.entry_id);
        assert_eq!(server.commit.borrow()["baseRevision"], 1);
        assert_eq!(client.state().base.path.as_deref(), Some(PATH));
        assert!(client.state().dirty.is_none());
        assert_eq!(client.received(), b"later save");
        assert_eq!(
            block_on(client.queue().push(vec![], || false))
                .unwrap()
                .mutations_pushed,
            0
        );
    }
}

#[test]
fn a_case_insensitive_lookup_can_confirm_an_undone_rename() {
    let (_, client) = super::changes::pair();
    let moved = "notes/Private.md";
    client.change(Some((moved, b"edited")));
    client.writer().files.borrow_mut().remove(moved);
    client.write(b"later save");
    let local = Local(&client);
    let report = block_on(reconcile::attempt(
        &local,
        &local,
        reconcile::Options::new(true, true, false, None),
        client.0.coordinator.watch(),
        || Ok(()),
        || {},
    ))
    .unwrap();
    assert_eq!(report.files_queued_for_upsert, 1);
    assert!(report.queued_deletes.is_empty());
    assert_eq!(client.state().local.unwrap().path.as_deref(), Some(PATH));
    assert_eq!(
        block_on(client.queue().push(vec![], || false))
            .unwrap()
            .mutations_pushed,
        1
    );
    assert_eq!(client.state().base.path.as_deref(), Some(PATH));
    assert_eq!(
        client.state().base.hash,
        Some(digest(&FileDigest::of(b"later save").sha256))
    );
}

#[test]
fn scan_can_replace_or_cancel_an_unsent_conflict_copy() {
    for remove in [false, true] {
        let (a, b) = super::changes::pair();
        b.edit(b"mine");
        a.push(1, b"theirs").unwrap();
        a.0.server.page(34, true);
        block_on(b.queue().pull(None)).unwrap();
        let path = b
            .writer()
            .files
            .borrow()
            .keys()
            .find(|p| p.contains("(conflict "))
            .unwrap()
            .clone();
        let local = Local(&b);
        let copy = block_on(local.local_at(&path)).unwrap().unwrap();
        if remove {
            b.writer().files.borrow_mut().remove(&path);
        } else {
            b.writer()
                .files
                .borrow_mut()
                .insert(path.clone(), b"revised".to_vec());
        }
        scan(&b);
        if !remove {
            // A stale missing-file scan must not cancel the replacement draft.
            let stale = sync_vault_store::Update {
                entry_id: copy.entry_id.clone(),
                local: Some(copy.clone()),
                delete_entry: true,
                ..Default::default()
            };
            assert!(
                block_on(store::run(&b.0.tables, crate::mutation::reconcile([stale]))).is_err()
            );
        }
        let result = block_on(b.queue().push(vec![], || false)).unwrap();
        assert_eq!(result.mutations_pushed, usize::from(!remove));
        let record = b.0.tables.get(&copy.entry_id);
        if remove {
            assert!(record.is_none())
        } else {
            let state = record.unwrap().state();
            assert_eq!(state.base.revision, 1);
            assert_eq!(
                state.base.hash,
                Some(digest(&FileDigest::of(b"revised").sha256))
            );
        }
        assert_eq!(b.received(), b"theirs");
    }
}
