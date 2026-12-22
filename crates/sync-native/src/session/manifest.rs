//! The file handle and both scratch indexes live on blocking workers.
//! No vault file bytes are persisted by this pass.
use super::*;
use rusqlite::{Connection, params};
use std::{
    cell::OnceCell,
    sync::{Arc, Mutex},
};
use sync_content::{
    stream::{RangeSource, SequentialSource, read_chunks},
    v3::{
        FileDigest, Id, Page,
        plan::{self, Origin, Previous, Scope},
    },
};
use sync_resources::memory::Hold;
use sync_runtime::application::blocks::manifest::{PagePlan, Source};

// Small edits usually have no pages. Create the page database only when
// a previous or newly planned manifest actually needs it.
#[derive(Default)]
struct Scratch(OnceCell<Connection>);
impl Scratch {
    fn db(&self) -> Result<&Connection> {
        if let Some(db) = self.0.get() {
            return Ok(db);
        }
        let db = Connection::open("")?;
        db.execute_batch("PRAGMA cache_size=-1024;
          CREATE TABLE pages(id BLOB PRIMARY KEY, records BLOB NOT NULL, origins BLOB) WITHOUT ROWID;
          CREATE TABLE owners(block BLOB PRIMARY KEY,page BLOB NOT NULL) WITHOUT ROWID;
          CREATE INDEX by_page ON owners(page);
          BEGIN;")?;
        Ok(self.0.get_or_init(|| db))
    }
    fn remember(&self, id: Id, page: &Page) -> Result<()> {
        self.db()?.execute(
            "INSERT INTO pages(id,records) VALUES(?,?)",
            params![id.bytes(), page.encode()],
        )?;
        Ok(())
    }
    fn page(&self, id: Id) -> Result<PagePlan> {
        let (bytes, flags): (Vec<u8>, Vec<u8>) = self.db()?.query_row(
            "SELECT records,origins FROM pages WHERE id=?",
            [id.bytes()],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let page = Page::decode(&bytes)?;
        let origins = flags
            .into_iter()
            .map(|v| match v {
                0 => Ok(Origin::Verified),
                1 => Ok(Origin::Fresh),
                2 => Ok(Origin::Repeated),
                _ => Err(invalid("Invalid plan origin")),
            })
            .collect::<Result<Vec<_>>>()?;
        let mut stmt = self
            .db()?
            .prepare_cached("SELECT block FROM owners WHERE page=?")?;
        let mut creates = std::collections::BTreeSet::new();
        for row in stmt.query_map([id.bytes()], |r| r.get::<_, [u8; 16]>(0))? {
            creates.insert(Id::from_bytes(row?)?);
        }
        Ok(PagePlan {
            page,
            origins,
            creates,
        })
    }
}
struct Planner<'a> {
    scratch: &'a Scratch,
    check: &'a dyn Fn() -> Result<()>,
}

impl plan::Host for Planner<'_> {
    type Error = Error;
    fn fresh_id(&mut self) -> Result<Id> {
        Ok(Id::from_bytes(*uuid::Uuid::new_v4().as_bytes())?)
    }
    async fn load_page(&mut self, id: Id) -> Result<Page> {
        (self.check)()?;
        let bytes: Vec<u8> = self.scratch.db()?.query_row(
            "SELECT records FROM pages WHERE id=?",
            [id.bytes()],
            |r| r.get(0),
        )?;
        Ok(Page::decode(&bytes)?)
    }
    async fn stage_page(&mut self, planned: plan::PlannedPage) -> Result<()> {
        (self.check)()?;
        let id = planned.descriptor.id;
        if planned.origin == Origin::Fresh {
            self.scratch.remember(id, &planned.page)?;
        }
        let flags: Vec<u8> = planned
            .blocks
            .iter()
            .map(|o| match o {
                Origin::Verified => 0,
                Origin::Fresh => 1,
                Origin::Repeated => 2,
            })
            .collect();
        self.scratch.db()?.execute(
            "UPDATE pages SET origins=? WHERE id=?",
            params![flags, id.bytes()],
        )?;
        // Declaration order follows page IDs, independently of scan order.
        let mut insert = self.scratch.db()?.prepare_cached(
            "INSERT INTO owners VALUES(?,?)
             ON CONFLICT(block) DO UPDATE SET page=min(page,excluded.page)",
        )?;
        for (b, o) in planned.page.records().iter().zip(planned.blocks) {
            if o != Origin::Verified {
                insert.execute(params![b.id.bytes(), id.bytes()])?;
            }
        }
        Ok(())
    }
}

mod read_ahead;

struct Snapshot {
    reads: read_ahead::PlanningReads,
    worker: Option<(LocalTasks<Error>, Hold)>,
    state: Arc<Mutex<(crate::vault::Source, Scratch)>>,
    expected: FileDigest,
}
pub(super) async fn open_held(
    vault: Vault,
    path: String,
    expected: FileDigest,
    tasks: LocalTasks<Error>,
    hold: Hold,
    reads: read_ahead::PlanningReads,
) -> Result<impl Source<Error = Error, Bytes = Vec<u8>>> {
    let file = blocking_read_held(&tasks, hold.clone(), move |check| {
        check()?;
        open(vault, path, expected)
    })
    .await?;
    let mut snapshot = snapshot(file, expected);
    snapshot.reads = reads;
    snapshot.worker = Some((tasks, hold));
    Ok(snapshot)
}

fn open(vault: Vault, path: String, expected: FileDigest) -> Result<crate::vault::Source> {
    let file = vault.open_source(&path, None)?;
    if file.length() != expected.length {
        return Err(Error::StaleLocal);
    }
    file.check_identity()?;
    Ok(file)
}

fn snapshot(file: crate::vault::Source, expected: FileDigest) -> Snapshot {
    Snapshot {
        state: Arc::new(Mutex::new((file, Scratch::default()))),
        expected,
        reads: Default::default(),
        worker: None,
    }
}
impl Snapshot {
    async fn with<T: Send + 'static>(
        &self,
        work: impl FnOnce(&mut crate::vault::Source, &Scratch, &dyn Fn() -> Result<()>) -> Result<T>
        + Send
        + 'static,
    ) -> Result<T> {
        let state = self.state.clone();
        let read = move |check: &dyn Fn() -> Result<()>| {
            let mut locked = state
                .lock()
                .map_err(|_| invalid("Interrupted upload plan"))?;
            let (file, scratch) = &mut *locked;
            check()?;
            work(file, scratch, check)
        };
        match &self.worker {
            Some((tasks, hold)) => blocking_read_held(tasks, hold.clone(), read).await,
            None => blocking_read(read).await,
        }
    }
}
fn scan<I: plan::Index>(
    file: &mut impl SequentialSource<Error = Error>,
    db: &Scratch,
    check: &dyn Fn() -> Result<()>,
    scope: Scope,
    previous: Option<Previous<'_>>,
    index: I,
) -> Result<plan::Root>
where
    Error: From<I::Error>,
{
    use futures_executor::block_on;
    let mut scan = block_on(plan::Scan::new(
        scope,
        index,
        Planner { scratch: db, check },
        previous.map(|p| (scope, p)),
        file.length(),
    ))?;
    let mut window = vec![0; plan::read_window(file.length())];
    read_chunks(file, &mut window, |chunk| {
        check()?;
        block_on(scan.push(chunk))
    })?;
    Ok(block_on(scan.finish())?.0)
}

impl Source for Snapshot {
    type Error = Error;
    type Bytes = Vec<u8>;
    async fn remember(&mut self, id: Id, page: Page) -> Result<bool> {
        self.with(move |_, db, _| db.remember(id, &page)).await?;
        Ok(true)
    }
    async fn plan(&mut self, scope: Scope, previous: Option<Previous<'_>>) -> Result<plan::Root> {
        let (block, manifest) = match previous {
            Some(Previous::Block(b)) => (Some(b), None),
            Some(Previous::Manifest(id, m)) => (None, Some((id, m.clone()))),
            None => (None, None),
        };
        let reads = self.reads.clone();
        let (root, mut pass) = self
            .with(move |file, db, check| {
                let mut reader = read_ahead::Reader::new(file, reads);
                let previous = block
                    .map(Previous::Block)
                    .or_else(|| manifest.as_ref().map(|(id, m)| Previous::Manifest(*id, m)));
                let root = if reader.length() <= sync_content::v3::MAX_BLOCK as u64
                    && db.0.get().is_none()
                {
                    scan(
                        &mut reader,
                        db,
                        check,
                        scope,
                        previous,
                        plan::MemoryIndex::default(),
                    )
                } else {
                    scan(
                        &mut reader,
                        db,
                        check,
                        scope,
                        previous,
                        crate::store::PlanIndex::open()?,
                    )
                }?;
                Ok((root, reader.pass))
            })
            .await?;
        // The upload and resume paths both discard a same-length edit,
        // but must still handle the mismatched root in their own way.
        pass.accepted = root.file() == self.expected;
        Ok(root)
    }
    async fn page(&self, id: Id) -> Result<PagePlan> {
        self.with(move |_, db, _| db.page(id)).await
    }
    async fn read(&self, offset: u64, length: u32) -> Result<Vec<u8>> {
        self.with(move |file, _, _| {
            if length as usize > sync_content::v3::MAX_BLOCK {
                return Err(invalid("Invalid block length"));
            }
            let mut bytes = vec![0; length as usize];
            file.read_range(offset, &mut bytes)?;
            Ok(bytes)
        })
        .await
    }
    async fn check_open(&self) -> Result<()> {
        self.with(|file, _, _| file.check_identity()).await
    }
    async fn check(&self) -> Result<()> {
        // Preserve the direct writer's precommit digest check, including
        // in-place edits that share a coarse modification timestamp.
        let expected = self.expected;
        self.with(move |file, _, _| {
            if expected.length > sync_content::v3::MAX_BLOCK as u64 {
                return file.check_identity();
            }
            let mut bytes = vec![0; expected.length as usize];
            file.read_range(0, &mut bytes)?;
            if FileDigest::of(&bytes) != expected {
                return Err(Error::StaleLocal);
            }
            Ok(())
        })
        .await
    }
}

#[cfg(test)]
#[path = "../../../sync-content/tests/support/prior.rs"]
mod prior;
#[cfg(test)]
mod windows;

#[cfg(test)]
mod tests {
    use super::*;
    use plan::{Host, PlannedPage};
    use std::fs;
    use sync_content::v3::{Block, KeyVersion, MAX_BLOCK, Members};

    async fn open(vault: Vault, path: String, expected: FileDigest) -> Result<Snapshot> {
        Ok(snapshot(super::open(vault, path, expected)?, expected))
    }

    fn id(n: u8) -> Id {
        format!("00000000-0000-4000-8000-{n:012}").parse().unwrap()
    }

    #[tokio::test]
    async fn stream_reuses_a_late_block_from_nine_prior_pages_and_rechecks_the_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.bin");
        let bytes = prior::edit();
        fs::write(&path, &bytes).unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let mut source = open(vault, "data.bin".into(), FileDigest::of(&bytes))
            .await
            .unwrap();
        let base = prior::base(9, async |id, page| {
            source.remember(id, page).await.map(drop)
        })
        .await
        .unwrap();
        let root = source
            .plan(
                prior::scope(),
                Some(Previous::Manifest(prior::id(20), &base)),
            )
            .await
            .unwrap();
        prior::check(root, &bytes);
        fs::rename(&path, dir.path().join("old.bin")).unwrap();
        fs::write(&path, &bytes).unwrap();
        assert_eq!(source.read(0, 1).await, Err(Error::StaleLocal));
        assert_eq!(source.check().await, Err(Error::StaleLocal));
    }

    #[tokio::test]
    async fn small_files_use_the_open_handle_for_planning_and_transfer() {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let scope = Scope {
            vault: id(1),
            entry: id(2),
            key_version: KeyVersion::MIN,
        };
        for bytes in [b"".as_slice(), b"note"] {
            fs::write(dir.path().join("note.md"), bytes).unwrap();
            let expected = FileDigest::of(bytes);
            let mut snapshot = open(vault.clone(), "note.md".into(), expected)
                .await
                .unwrap();
            let root = snapshot.plan(scope, None).await.unwrap();
            assert_eq!(root.file(), expected);
            assert!(matches!(root, plan::Root::Block(_)));
            assert_eq!(snapshot.read(0, bytes.len() as u32).await.unwrap(), bytes);
            snapshot.release_bytes();
            snapshot.check().await.unwrap();
        }
    }

    #[tokio::test]
    async fn same_size_edit_with_restored_timestamp_fails_the_commit_check() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("note.md");
        fs::write(&path, b"abcd").unwrap();
        let before = path.metadata().unwrap().modified().unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let source = open(vault, "note.md".into(), FileDigest::of(b"abcd"))
            .await
            .unwrap();
        fs::write(&path, b"abce").unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(before)
            .unwrap();
        assert_eq!(source.check().await, Err(Error::StaleLocal));
    }

    #[tokio::test]
    async fn native_pass_spans_windows_and_detects_a_replaced_source() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("data.bin");
        let data = vec![0; MAX_BLOCK + 1];
        fs::write(&path, &data).unwrap();
        let vault = Vault::new(dir.path(), dir.path()).unwrap();
        let expected = FileDigest::of(&data);
        let mut snapshot = open(vault, "data.bin".into(), expected).await.unwrap();
        let scope = Scope {
            vault: id(1),
            entry: id(2),
            key_version: KeyVersion::MIN,
        };
        let plan = snapshot.plan(scope, None).await.unwrap();
        assert_eq!(plan.file(), expected);
        let plan::Root::Manifest { manifest, .. } = plan else {
            panic!()
        };
        let Members::Blocks(blocks) = manifest.members() else {
            panic!()
        };
        assert_eq!(blocks.len(), 2);
        assert_eq!(snapshot.read(MAX_BLOCK as u64, 1).await.unwrap(), [0]);
        fs::rename(&path, dir.path().join("previous.bin")).unwrap();
        fs::write(&path, &data).unwrap();
        assert_eq!(snapshot.check().await, Err(Error::StaleLocal));
        assert_eq!(snapshot.read(0, 1).await, Err(Error::StaleLocal));
    }

    #[tokio::test]
    async fn lowest_page_declares_a_shared_block_even_if_scanned_last() {
        let db = Scratch::default();
        let mut host = Planner {
            scratch: &db,
            check: &|| Ok(()),
        };
        let block = Block {
            id: id(1),
            length: 1 << 20,
            sha256: [9; 32],
        };
        let page = Page::new(vec![block, block]).unwrap();
        for (n, origin) in [(3, Origin::Fresh), (2, Origin::Repeated)] {
            host.stage_page(PlannedPage {
                descriptor: page.descriptor(id(n), 0, 0),
                origin: Origin::Fresh,
                page: page.clone(),
                blocks: vec![origin, Origin::Repeated],
            })
            .await
            .unwrap();
        }
        assert!(db.page(id(3)).unwrap().creates.is_empty());
        assert_eq!(
            db.page(id(2))
                .unwrap()
                .creates
                .into_iter()
                .collect::<Vec<_>>(),
            [block.id]
        );
        assert_eq!(
            db.page(id(3)).unwrap().origins,
            [Origin::Fresh, Origin::Repeated]
        );
        assert_eq!(host.load_page(id(2)).await.unwrap(), page);
    }
}
