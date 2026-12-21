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
    async fn excluded_alias(&self, _: &str) -> Result<Exclusion, String> {
        Ok(Exclusion::Rule(false))
    }
}
impl Scan for Local<'_> {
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
    async fn lookup(&self, _: &str) -> Result<Option<Listed>, String> {
        unreachable!()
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
