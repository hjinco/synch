//! V3 test driver. A single timeline owns the order of all peer I/O.
//! Fresh vault keys, encrypted bodies and nonces never enter the event stream.
#[cfg(test)]
mod delayed_rename;
#[cfg(test)]
mod replacement;
#[cfg(test)]
mod retirement;
mod timeline;
use crate::{
    Config, Device, Result,
    clock::{Clock, Environment, Link},
    remote::Remote,
};
use futures_util::future::try_join_all;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    future::{pending, poll_fn},
    rc::Rc,
    task::Poll,
};
use sync_platform::{Crypto, native_crypto::MappedCrypto};
use sync_runtime::local::events::Change;
use sync_vault_io::Writer;
pub use timeline::{Activity, Event, Step};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Fault {
    AfterWrite,
    AfterCommit,
    NetworkError,
    WriteError,
}

const INJECTED: &str = "simulated I/O failure";

type Selector = Box<dyn FnMut(&[u64]) -> u64>;

struct Control {
    choose: RefCell<Selector>,
    remaining: Cell<usize>,
}

#[derive(Clone)]
pub(crate) struct Controller(Rc<Control>);

impl Controller {
    pub fn choose(&self, jobs: &[u64]) -> u64 {
        (self.0.choose.borrow_mut())(jobs)
    }

    pub fn poll(&self) {
        self.0.remaining.update(|steps| {
            steps
                .checked_sub(1)
                .expect("simulation poll limit exceeded")
        });
    }
}

#[derive(Default)]
pub(crate) struct Faults {
    armed: Cell<Option<(Fault, u8)>>,
    triggered: Cell<Option<Fault>>,
}

impl Faults {
    pub async fn hit(&self, point: Fault) -> Result<()> {
        let Some((fault, skip)) = self.armed.get() else {
            return Ok(());
        };
        if point != fault {
            return Ok(());
        }
        if skip > 0 {
            self.armed.set(Some((point, skip - 1)));
            return Ok(());
        }
        self.armed.take();
        self.triggered.set(Some(point));
        match point {
            Fault::AfterCommit | Fault::AfterWrite => pending().await,
            Fault::NetworkError | Fault::WriteError => Err(INJECTED.into()),
        }
    }
}

pub struct World {
    clock: Clock,
    config: Config,
    devices: Vec<Device>,
    key: Zeroizing<Vec<u8>>,
    remote: Rc<RefCell<Remote>>,
}

impl World {
    pub fn new(peers: usize, choose: impl FnMut(&[u64]) -> u64 + 'static) -> Result<Self> {
        let mut key = Zeroizing::new(vec![0; 32]);
        MappedCrypto::default().random(&mut key)?;

        let config = Config {
            environment: Environment {
                rtt_ms: 1.,
                stat_ms: 1.,
                read_ms: 1.,
                write_ms: 1.,
                disk_bytes_per_second: 1_000_000,
                links: vec![Link {
                    after_ms: 0,
                    upload: 1_000_000,
                    download: 1_000_000,
                }],
            },
            concurrency: 4,
            readers: 2,
            batch_size: 4,
            memory_mib: 128,
        };
        let clock = Clock::new(&config.environment);
        let control = Controller(Rc::new(Control {
            choose: RefCell::new(Box::new(choose)),
            remaining: Cell::new(100_000),
        }));
        clock.control(control);
        let remote = Rc::new(RefCell::new(Remote::simulation(clock.clone())?));
        let mut world = Self {
            clock,
            config,
            devices: Vec::with_capacity(peers),
            key,
            remote,
        };
        for _ in 0..peers {
            world.join()?;
        }
        Ok(world)
    }

    pub fn join(&mut self) -> Result<usize> {
        let index = self.devices.len();
        let device = Device::on_clock(
            &self.config,
            self.remote.clone(),
            &self.key,
            (index as u64 + 1) << 32,
            self.clock.peer(),
        )?;
        device.budget.enable_metrics();
        self.devices.push(device);
        Ok(index)
    }

    pub fn write(&self, peer: usize, path: &str, bytes: Vec<u8>) -> Result<()> {
        let d = &self.devices[peer];
        let change = if d.vault.files.borrow().contains_key(path) {
            Change::Modify
        } else {
            Change::Create
        };
        d.vault.put(path, bytes);
        self.clock.run(d.observe(path, change))
    }

    pub fn rename(&self, peer: usize, from: &str, to: &str) -> Result<()> {
        let d = &self.devices[peer];
        self.clock.run(async {
            d.vault.rename(from, to).await?;
            d.observe(
                to,
                Change::Rename {
                    old_path: from.into(),
                    from_included: true,
                    has_file: true,
                },
            )
            .await
        })
    }

    pub fn delete(&self, peer: usize, path: &str) -> Result<()> {
        let d = &self.devices[peer];
        self.clock.run(async {
            d.vault.remove(path).await?;
            d.observe(path, Change::Delete).await
        })
    }

    pub fn reopen(&mut self, peer: usize) -> Result<()> {
        crate::admission::checked(&self.devices[peer])?;
        self.devices[peer] = self.devices[peer].restart(&self.key)?;
        self.devices[peer].startup_scan.set(true);
        self.devices[peer].budget.enable_metrics();
        Ok(())
    }

    pub fn scan(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].scan()).map(drop)
    }

    pub fn push(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].sync(true))
    }

    pub fn pull(&self, peer: usize) -> Result<()> {
        self.clock.run(self.devices[peer].sync(false))
    }

    pub fn push_all(&self) -> Result<()> {
        self.drain_all(true)
    }

    pub fn pull_all(&self) -> Result<()> {
        self.drain_all(false)
    }

    fn drain_all(&self, upload: bool) -> Result<()> {
        self.clock
            .run(try_join_all(self.devices.iter().map(|d| d.sync(upload))))
            .map(drop)
    }

    pub fn interrupt(&mut self, peer: usize, fault: Fault) -> Result<()> {
        let control = &self.devices[peer].clock.1;
        control.triggered.take();
        control.armed.set(Some((fault, 0)));
        let result = self.clock.run(async {
            let mut work = std::pin::pin!(self.devices[peer].drain(fault == Fault::AfterCommit));
            poll_fn(|cx| {
                let poll = work.as_mut().poll(cx);
                if control.triggered.get().is_some()
                    && poll.is_pending()
                    && matches!(fault, Fault::AfterWrite | Fault::AfterCommit)
                {
                    // Drop the whole session operation at the durable boundary.
                    Poll::Ready(Ok(()))
                } else {
                    poll
                }
            })
            .await
        });
        control.armed.take();
        if control.triggered.take().is_none() {
            result?;
            return Err(format!("missed fault {fault:?}"));
        }
        match fault {
            Fault::AfterWrite | Fault::AfterCommit => {
                result?;
                self.reopen(peer)
            }
            _ if result.as_ref().err().map(String::as_str) == Some(INJECTED) => Ok(()),
            _ => Err(format!("unexpected fault result {result:?}")),
        }
    }

    pub fn files(&self, peer: usize) -> BTreeMap<String, Vec<u8>> {
        self.devices[peer]
            .vault
            .files
            .borrow()
            .iter()
            .map(|(name, file)| (name.clone(), file.bytes.as_ref().clone()))
            .collect()
    }

    pub fn cursor(&self) -> u64 {
        self.remote.borrow().cursor
    }

    pub fn cursors_aligned(&self) -> bool {
        let remote = self.cursor();
        self.devices
            .iter()
            .all(|d| d.store.cursor_value() == remote)
    }

    pub fn stale_rejections(&self) -> usize {
        self.remote.borrow().stale_rejections
    }

    pub fn writes(&self) -> (u64, usize, usize) {
        let mut uploads = 0;
        let mut commits = 0;
        for d in &self.devices {
            let stats = d.stats().borrow();
            uploads += stats.upload_requests;
            commits += stats.commits.len();
        }
        (self.cursor(), uploads, commits)
    }

    pub fn verify_store(&self, peer: usize) -> Result<BTreeMap<String, String>> {
        let device = &self.devices[peer];
        let files = device.vault.files.borrow();
        let hashes = files
            .iter()
            .map(|(path, file)| (path.clone(), crate::digest(&file.bytes)))
            .collect();
        device.store.verify(&hashes, self.cursor())?;
        device
            .store
            .verify_heads(&self.remote.borrow().heads()?, &files)?;
        crate::admission::checked(device)?;
        Ok(device.store.identities())
    }
}

impl Device {
    // A newer commit can retire a root between listing and GET. Re-list from
    // the durable cursor, including when resuming a cancelled installation.
    async fn sync(&self, upload: bool) -> Result<()> {
        let mut pull_first = false;
        let mut last_retry = None;
        loop {
            let result = self.drain(upload && !pull_first).await;
            match result {
                Err(e) if e == "invalid_reference" => {
                    // Several writers can each retire a different version.
                    // Re-list only while behind, and never retry the same
                    // stalled cursor pair. A successful pull still owes a push.
                    let remote = self.remote.borrow().cursor;
                    let local = self.store.cursor_value();
                    if local >= remote || last_retry.is_some_and(|p| (remote, local) <= p) {
                        return Err(e);
                    }
                    last_retry = Some((remote, local));
                    pull_first = true;
                }
                Ok(()) if pull_first && upload => {
                    pull_first = false;
                }
                other => return other,
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use sync_content::{ContentRef, Operation, v3::Revision};
    use sync_runtime::application::blocks::Host;

    fn move_revision(device: &Device, delete: bool) -> Revision {
        Revision {
            entry_id: device.next_id(),
            revision: 2,
            op: if delete {
                Operation::Delete
            } else {
                Operation::Upsert
            },
            content_ref: (!delete).then(|| ContentRef::Block(device.next_id())),
        }
    }

    fn admitted(device: &Device, limit: u64) -> Result<Device> {
        let grant = device.clock.run(device.budget.request_bounded(limit))?;
        let mut reader = device.for_grant(&grant);
        reader.limit_verification(limit);
        Ok(reader)
    }

    #[test]
    fn a_save_during_a_checked_move_never_leaves_the_source_path() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let d = &admitted(&world.devices[0], 3)?;
        let hash = crate::digest(b"old");
        for to in [Some("copy.md"), None] {
            let mut outcomes = [false; 2];
            for delay in 0..10 {
                d.vault.files.borrow_mut().clear();
                d.vault.put("a.md", b"old".to_vec());
                let revision = move_revision(d, to.is_none());
                let edit = async {
                    for _ in 0..delay {
                        world.clock.stat().await;
                    }
                    d.vault.put("a.md", b"new".to_vec());
                    // An already invalidated move must leave the next write fault armed.
                    d.clock.1.armed.set(Some((Fault::WriteError, 0)));
                };
                let (moved, ()) = world.clock.run(futures_util::future::join(
                    d.move_checked("a.md", to, &hash, revision),
                    edit,
                ));
                assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"new");
                assert_eq!(d.clock.1.armed.take(), Some((Fault::WriteError, 0)));
                let moved = moved?;
                outcomes[usize::from(moved)] = true;
                if let Some(to) = to {
                    assert_eq!(
                        d.vault.file(to).ok().map(|f| f.bytes),
                        moved.then(|| Rc::new(b"old".to_vec()))
                    );
                }
            }
            assert_eq!(
                outcomes,
                [true, true],
                "exercise saves on both sides of the move"
            );
        }
        Ok(())
    }

    #[test]
    fn a_capture_is_bound_to_its_revision_and_never_overwrites_a_new_file() -> Result<()> {
        let mut world = World::new(2, |ids| ids[0])?;
        let d = admitted(&world.devices[0], 3)?;
        let hash = crate::digest(b"old");
        let revision = move_revision(&d, false);
        d.vault.put("a.md", b"old".to_vec());
        d.vault.put("b.md", b"occupied".to_vec());
        assert!(
            !world
                .clock
                .run(d.move_checked("a.md", Some("b.md"), &hash, revision))?
        );
        assert_eq!(d.vault.file("b.md")?.bytes.as_slice(), b"occupied");
        assert!(
            world
                .clock
                .run(d.move_checked("a.md", None, &hash, revision))?
        );
        drop(d);
        world.reopen(0)?;
        let d = admitted(&world.devices[0], 3)?;
        assert!(
            world
                .clock
                .run(d.move_checked("a.md", None, &hash, revision))?
        );
        let later = Revision {
            revision: 3,
            ..revision
        };
        assert!(!world.clock.run(d.restore_capture("a.md", &hash, later))?);
        assert!(
            !world
                .clock
                .run(d.restore_capture("a.md", &crate::digest(b"wrong"), revision))?
        );
        d.vault.put("a.md", b"new".to_vec());
        assert!(
            !world
                .clock
                .run(d.restore_capture("a.md", &hash, revision))?
        );
        assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"new");
        world.clock.run(d.vault.remove("a.md"))?;
        assert!(
            world
                .clock
                .run(d.restore_capture("a.md", &hash, revision))?
        );
        assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"old");
        Ok(())
    }

    #[test]
    fn moves_check_the_admitted_size_on_capture_and_recovery() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let d = &world.devices[0];
        let small = admitted(d, 3)?;
        let large = admitted(d, 4)?;
        let hash = crate::digest(b"four");
        let revision = move_revision(d, false);
        d.vault.put("a.md", b"four".to_vec());
        assert!(
            !world
                .clock
                .run(small.move_checked("a.md", None, &hash, revision))?
        );
        assert_eq!(d.stats().borrow().read_calls, 0);
        assert!(
            world
                .clock
                .run(large.move_checked("a.md", None, &hash, revision))?
        );
        assert!(
            !world
                .clock
                .run(small.restore_capture("a.md", &hash, revision))?
        );
        assert_eq!(d.stats().borrow().read_calls, 1);
        assert!(
            world
                .clock
                .run(large.restore_capture("a.md", &hash, revision))?
        );
        assert_eq!(d.vault.file("a.md")?.bytes.as_slice(), b"four");
        Ok(())
    }

    #[test]
    fn a_move_interrupted_after_publication_can_resume_on_reopen() -> Result<()> {
        for delete in [false, true] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "a.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull(1)?;
            if delete {
                world.delete(0, "a.md")?;
            } else {
                world.rename(0, "a.md", "b.md")?;
            }
            world.push(0)?;
            world.interrupt(1, Fault::WriteError)?;
            assert_eq!(world.files(1)["a.md"], b"initial");
            world.interrupt(1, Fault::AfterWrite)?;
            assert_eq!(world.files(0), world.files(1));
            world.pull_all()?;
            assert_eq!(world.files(0), world.files(1));
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    #[test]
    fn block_readers_enforce_their_own_limits_before_reading_file_bytes() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let device = &world.devices[0];
        device.vault.put("a.md", b"longer".to_vec());
        world.clock.run(async {
            let grant = device.budget.request_bounded(64).await?;
            let mut small = device.for_grant(&grant);
            let mut large = small.clone();
            small.limit_verification(5);
            large.limit_verification(6);
            assert!(!small.fits_verification("a.md").await?);
            assert!(large.fits_verification("a.md").await?);
            let error = small.upload_digest("a.md", 5).await.unwrap_err();
            assert!(small.deferred_snapshot(&error));
            assert!(small.deferred_snapshot(&small.source("a.md").await.unwrap_err()));
            assert_eq!(device.stats().borrow().read_calls, 0);
            assert_eq!(large.source("a.md").await?, b"longer");

            // Verification may see a smaller file. A planned upload must
            // still have exactly the queued number of bytes.
            device.vault.put("a.md", b"new".to_vec());
            let error = small.snapshot("a.md", 5, grant.hold(5)?).await.unwrap_err();
            assert!(small.deferred_snapshot(&error));
            assert_eq!(device.stats().borrow().read_calls, 1);
            assert_eq!(
                small.upload_digest("a.md", 5).await?,
                (crate::digest(b"new"), 3)
            );
            Ok(())
        })
    }

    #[test]
    fn a_snapshot_rejects_a_same_length_replacement_during_the_read() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let device = &world.devices[0];
        device.vault.put("a.md", b"first".to_vec());
        world.clock.run(async {
            let grant = device.budget.request_bounded(5).await?;
            let mut read = std::pin::pin!(device.snapshot("a.md", 5, grant.hold(5)?));
            assert!(futures_util::poll!(&mut read).is_pending());
            device.vault.put("a.md", b"other".to_vec());
            let error = read.await.unwrap_err();
            assert!(!device.deferred_snapshot(&error));
            Ok(())
        })
    }

    #[test]
    fn a_watcher_retries_a_same_size_or_larger_save_during_disk_io() -> Result<()> {
        for bytes in [b"other".as_slice(), b"longer save"] {
            let world = World::new(2, |ids| ids[0])?;
            let device = &world.devices[0];
            device.vault.put("a.md", b"first".to_vec());
            let mut watcher = std::pin::pin!(device.observe("a.md", Change::Create));
            let mut saved = false;
            world.clock.run(poll_fn(|cx| {
                // The first stat sizes the grant. The second opens the snapshot.
                let opening = device.stats().borrow().stat_calls == 2;
                let result = watcher.as_mut().poll(cx);
                if opening && !saved {
                    device.vault.put("a.md", bytes.to_vec());
                    saved = true;
                }
                result
            }))?;
            assert!(saved);
            assert_eq!(device.stats().borrow().read_calls, 2);
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.files(1)["a.md"], bytes);
        }
        Ok(())
    }

    #[test]
    fn a_scan_cannot_pair_new_bytes_with_an_old_stat_before_the_watcher_runs() -> Result<()> {
        for save in [Some(b"other".as_slice()), Some(b"longer save"), None] {
            let world = World::new(2, |ids| ids[0])?;
            let device = &world.devices[0];
            device.vault.put("a.md", b"first".to_vec());
            world.clock.run(async {
                let mut scan = std::pin::pin!(device.scan());
                assert!(futures_util::poll!(&mut scan).is_pending());
                if let Some(bytes) = save {
                    device.vault.put("a.md", bytes.to_vec());
                } else {
                    device.vault.remove("a.md").await?;
                }
                scan.await
            })?;
            assert_eq!(
                device.stats().borrow().list_pages,
                if save.is_some() { 2 } else { 1 }
            );
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
            assert_eq!(world.files(1).get("a.md").map(Vec::as_slice), save);
        }
        Ok(())
    }

    #[test]
    fn scan_reopens_the_listing_if_a_watcher_wins_the_race() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let device = &world.devices[0];
        device.vault.put("a.md", b"first".to_vec());
        let summary = world.clock.run(async {
            let mut scan = std::pin::pin!(device.scan());
            assert!(futures_util::poll!(&mut scan).is_pending());
            device.vault.put("a.md", b"after save".to_vec());
            device.observe("a.md", Change::Create).await?;
            device.vault.put("b.md", b"new".to_vec());
            scan.await
        })?;
        assert_eq!(summary.files_scanned, 2);
        assert_eq!(device.stats().borrow().list_pages, 2);
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        assert_eq!(
            world.devices[1].vault.file("a.md")?.bytes.as_slice(),
            b"after save"
        );
        Ok(())
    }

    #[test]
    fn a_reopened_device_scans_once_before_transfers_even_after_cancellation() -> Result<()> {
        for upload in [false, true] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            // A save reached disk just before the old session lost its watcher.
            world.devices[0].vault.put("note.md", b"changed".to_vec());
            world.reopen(0)?;
            let device = &world.devices[0];
            let pages = device.stats().borrow().list_pages;
            world.clock.run(async {
                let mut first = std::pin::pin!(device.sync(upload));
                assert!(futures_util::poll!(&mut first).is_pending());
            });
            world.clock.run(device.sync(upload))?;
            assert_eq!(device.stats().borrow().list_pages, pages + 1);
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(device.stats().borrow().list_pages, pages + 1);
            assert_eq!(world.files(1)["note.md"], b"changed");
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    #[test]
    fn a_chain_of_moves_can_cross_a_missed_intermediate_rename() -> Result<()> {
        for (interrupted, duplicate) in [(false, true), (true, true), (false, false), (true, false)]
        {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"original".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let original = world.verify_store(0)?["note.md"].clone();
            if interrupted {
                world.rename(0, "note.md", "first.md")?;
                world.interrupt(0, Fault::AfterCommit)?;
                assert_eq!(
                    world.rename(0, "first.md", "second.md").err().as_deref(),
                    Some("Unresolved v3 revision")
                );
            } else {
                // A crash can drop the watcher after the filesystem move.
                world
                    .clock
                    .run(world.devices[0].vault.rename("note.md", "second.md"))?;
            }
            world.rename(0, "second.md", "final.md")?;
            if duplicate {
                if interrupted {
                    world.scan(0)?;
                }
                world.write(0, "final.md", b"original".to_vec())?;
            }
            world.push(0)?;
            world.pull_all()?;
            world.push(0)?;
            world.pull_all()?;
            for peer in 0..2 {
                assert_eq!(world.files(peer).len(), 1);
                assert_eq!(world.files(peer)["final.md"], b"original");
                assert_eq!(world.verify_store(peer)?["final.md"], original);
            }
            assert_eq!(world.cursor(), 2 + u64::from(interrupted));
        }
        Ok(())
    }

    fn check_move_and_copies(
        world: &World,
        old: &str,
        original: &str,
        bytes: &[u8],
        moved: bool,
    ) -> Result<()> {
        // Both new copies sort before the moved file. Neither can claim
        // its history, even when imported from an excluded folder.
        world.write(0, "copy.md", bytes.to_vec())?;
        let d = &world.devices[0];
        d.vault.put("added.md", bytes.to_vec());
        world.clock.run(d.observe(
            "added.md",
            Change::Rename {
                old_path: "excluded/temp.md".into(),
                from_included: false,
                has_file: true,
            },
        ))?;
        world.write(0, "final.md", bytes.to_vec())?;
        for _ in 0..2 {
            world.push(0)?;
            world.pull_all()?;
        }
        let ids = world.verify_store(0)?;
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(world.files(0), world.files(1));
        for name in ["copy.md", "added.md"] {
            assert_eq!(world.files(0)[name], bytes);
            assert_ne!(ids[name], original);
        }
        assert_eq!(world.files(0)["final.md"], bytes);
        if moved {
            assert_eq!(ids.len(), 3);
            assert_eq!(ids["final.md"], original);
        } else {
            assert_eq!(ids.len(), 4);
            assert_eq!(ids[old], original);
            assert_ne!(ids["final.md"], original);
            assert_eq!(world.files(0)[old], bytes);
        }
        Ok(())
    }

    #[test]
    fn a_save_before_the_restart_scan_can_follow_an_unobserved_move() -> Result<()> {
        for moved in [true, false] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"first".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let original = world.verify_store(0)?["note.md"].clone();
            if moved {
                world
                    .clock
                    .run(world.devices[0].vault.rename("note.md", "final.md"))?;
            }
            world.reopen(0)?;
            check_move_and_copies(&world, "note.md", &original, b"first", moved)?;
        }
        Ok(())
    }

    #[test]
    fn copies_and_saves_cannot_steal_a_pending_move_even_after_restart() -> Result<()> {
        for (edited, restart) in [(false, true), (false, false), (true, true), (true, false)] {
            for (committed, moved) in [(false, true), (false, false), (true, true), (true, false)] {
                let mut world = World::new(2, |ids| ids[0])?;
                world.write(0, "note.md", b"first".to_vec())?;
                world.push(0)?;
                world.pull_all()?;
                let original = world.verify_store(0)?["note.md"].clone();
                world.rename(0, "note.md", "temp.md")?;
                let bytes = if edited {
                    world.write(0, "temp.md", b"modified".to_vec())?;
                    b"modified".as_slice()
                } else {
                    b"first".as_slice()
                };
                if committed {
                    world.interrupt(0, Fault::AfterCommit)?;
                }
                if moved && committed {
                    assert_eq!(
                        world.rename(0, "temp.md", "final.md").err().as_deref(),
                        Some("Unresolved v3 revision")
                    );
                } else if moved {
                    // A queued move can also survive a missed notification.
                    world
                        .clock
                        .run(world.devices[0].vault.rename("temp.md", "final.md"))?;
                }
                if restart {
                    world.reopen(0)?;
                }
                check_move_and_copies(&world, "temp.md", &original, bytes, moved)?;
            }
        }
        Ok(())
    }

    #[test]
    fn a_new_empty_file_during_startup_is_independent_of_an_offline_deletion() -> Result<()> {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "old.md", vec![])?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?["old.md"].clone();
        world.clock.run(world.devices[0].vault.remove("old.md"))?;
        world.reopen(0)?;
        let d = &world.devices[0];
        let pages = d.stats().borrow().list_pages;
        world.write(0, "new.md", vec![])?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(ids.len(), 1);
        assert_ne!(ids["new.md"], original);
        assert_eq!(d.stats().borrow().list_pages, pages + 1);
        Ok(())
    }

    #[test]
    fn moving_a_brand_new_file_before_the_create_event_still_uploads_it() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        world.devices[0].vault.put("temp.md", b"new".to_vec());
        world.rename(0, "temp.md", "note.md")?;
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["note.md"], b"new");
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        assert_eq!(world.cursor(), 1);
        Ok(())
    }

    #[test]
    fn returning_an_untracked_save_with_the_same_stat_keeps_the_verified_edit() -> Result<()> {
        for pending in [true, false] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"first".to_vec())?;
            if pending {
                world.interrupt(0, Fault::AfterCommit)?;
                world.pull(1)?;
            } else {
                world.push(0)?;
                world.pull_all()?;
                world.scan(0)?;
                world.reopen(0)?;
            }
            let original = world.verify_store(1)?["note.md"].clone();
            let d = &world.devices[0];
            world.clock.run(d.vault.rename("note.md", "temp.md"))?;
            // A coarse filesystem clock can report the same mtime and size.
            d.vault.files.borrow_mut().get_mut("temp.md").unwrap().bytes =
                Rc::new(b"other".to_vec());
            world.clock.run(d.observe("temp.md", Change::Modify))?;
            world.rename(0, "temp.md", "note.md")?;
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.files(1)["note.md"], b"other", "pending={pending}");
            assert_eq!(world.verify_store(1)?["note.md"], original);
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    fn stop_upload_at(world: &World, phase: sync_vault_store::UploadPhase) -> Result<()> {
        let device = &world.devices[0];
        world.clock.run(async {
            let mut push = std::pin::pin!(device.drain(true));
            poll_fn(|cx| {
                let progress = push.as_mut().poll(cx);
                let current = device
                    .store
                    .local_state("b.md")
                    .and_then(|s| s.dirty)
                    .and_then(|p| p.upload_phase());
                if current == Some(phase) && progress.is_pending() {
                    return Poll::Ready(Ok(()));
                }
                progress.map(|result| result.and(Err(format!("missed upload phase {phase:?}"))))
            })
            .await
        })
    }

    #[test]
    fn a_cancelled_upload_matches_only_the_interrupted_move_once() -> Result<()> {
        use sync_vault_store::UploadPhase::{Committing, Sending};
        for phase in [Sending, Committing] {
            let world = World::new(2, |ids| ids[0])?;
            world.write(0, "b.md", b"original".to_vec())?;
            stop_upload_at(&world, phase)?;
            let d = &world.devices[0];
            let (id, mutation) = d.store.unconfirmed_upload("b.md").unwrap();
            let mut moved = BTreeMap::from([(id.clone(), mutation)]);
            assert!(!d.store.take_reopened(&mut moved));
            assert_eq!(moved.len(), 1);
            world.clock.run(d.vault.rename("b.md", "c.md"))?;
            assert_eq!(
                world.push(0).err().as_deref(),
                Some("Upload source changed")
            );
            let mut unrelated = BTreeMap::from([(id, "unrelated".into())]);
            assert!(!d.store.take_reopened(&mut unrelated));
            assert!(unrelated.is_empty());
            assert!(d.store.take_reopened(&mut moved));
            assert!(!d.store.take_reopened(&mut moved));
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.files(1)["c.md"], b"original");
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    #[test]
    fn an_accepted_upload_cannot_authorize_a_retry_after_a_move() -> Result<()> {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "b.md", b"original".to_vec())?;
        world.interrupt(0, Fault::AfterCommit)?;
        let d = &world.devices[0];
        let (id, mutation) = d.store.unconfirmed_upload("b.md").unwrap();
        let mut moved = BTreeMap::from([(id, mutation)]);
        world.clock.run(d.vault.rename("b.md", "c.md"))?;
        world.pull(0)?;
        assert!(!d.store.take_reopened(&mut moved));
        assert!(moved.is_empty());
        world.push(0)?;
        world.pull_all()?;
        assert_eq!(world.files(1)["c.md"], b"original");
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        Ok(())
    }

    #[test]
    fn a_move_never_retires_an_unresolved_upload() -> Result<()> {
        use sync_vault_store::{
            Op, PushWrite,
            UploadPhase::{Committing, Planning, Sending},
        };
        for phase in [Sending, Committing, Planning] {
            let world = World::new(2, |ids| ids[0])?;
            world.write(0, "a.md", b"published".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            world.write(0, "b.md", b"old".to_vec())?;
            stop_upload_at(&world, phase)?;
            let d = &world.devices[0];
            if phase != Committing {
                // A journal for another vault is never evidence of an unsent edit here.
                let state = d.store.local_state("b.md").unwrap();
                let foreign = "00000000-0000-4000-8000-000000000099".parse().unwrap();
                let (write, _) =
                    PushWrite::upload(Some(state.clone()), state.into(), phase, foreign);
                assert!(
                    world
                        .clock
                        .run(sync_vault_store::run(&d.store, Op::CommitPush(vec![write])))?
                );
            }
            let before = d.store.local_state("b.md").unwrap();
            assert_eq!(
                d.store.unconfirmed_upload("b.md").is_some(),
                phase == Committing
            );
            world.clock.run(d.vault.remove("b.md"))?;
            world.rename(0, "a.md", "b.md")?;
            assert_eq!(d.store.local_state("b.md"), Some(before));
            assert!(d.store.local_state("a.md").is_some());
        }
        Ok(())
    }

    #[test]
    fn a_late_rename_over_an_abandoned_create_also_publishes_the_new_source() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"published".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let original = world.verify_store(0)?["a.md"].clone();
        world.write(0, "b.md", b"abandoned".to_vec())?;
        let d = &world.devices[0];
        world.clock.run(d.vault.remove("b.md"))?;
        world.clock.run(d.vault.rename("a.md", "b.md"))?;
        d.vault.put("a.md", b"replacement".to_vec());
        world.clock.run(d.observe(
            "b.md",
            Change::Rename {
                old_path: "a.md".into(),
                from_included: true,
                has_file: true,
            },
        ))?;
        world.push(0)?;
        world.pull_all()?;
        let ids = world.verify_store(0)?;
        assert_eq!(ids, world.verify_store(1)?);
        assert_eq!(ids["b.md"], original);
        assert_ne!(ids["a.md"], original);
        assert_eq!(world.files(1)["a.md"], b"replacement");
        assert_eq!(world.files(1)["b.md"], b"published");
        Ok(())
    }

    #[test]
    fn moving_a_published_file_over_an_abandoned_create_preserves_history() -> Result<()> {
        use sync_vault_store::UploadPhase::{Planning, Sending};
        for (phase, draft, edited) in [
            (None, b"old".as_slice(), false),
            (None, b"published", false),
            (Some(Planning), b"old", false),
            (Some(Planning), b"old", true),
            (Some(Sending), b"old", false),
            (Some(Sending), b"old", true),
        ] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "a.md", b"published".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let original = world.verify_store(0)?["a.md"].clone();
            // The other name disappeared before its create could be
            // sent. Its watcher was lost, so the local draft remains.
            world.write(0, "b.md", draft.to_vec())?;
            if let Some(phase) = phase {
                stop_upload_at(&world, phase)?;
            }
            let expected = if edited {
                world.write(0, "a.md", b"updated".to_vec())?;
                b"updated".as_slice()
            } else {
                b"published".as_slice()
            };
            world.clock.run(world.devices[0].vault.remove("b.md"))?;
            world.rename(0, "a.md", "b.md")?;
            world.reopen(0)?;
            world.push(0)?;
            world.pull_all()?;
            let fresh = world.join()?;
            world.pull(fresh)?;
            for peer in [0, 1, fresh] {
                let ids = world.verify_store(peer)?;
                assert_eq!(ids.len(), 1);
                assert_eq!(ids["b.md"], original, "phase={phase:?} edited={edited}");
                assert_eq!(world.files(peer)["b.md"], expected);
            }
            assert_eq!(world.cursor(), 2);
        }
        Ok(())
    }

    #[test]
    fn renaming_over_an_unconfirmed_entry_defers_to_the_original_receipt() -> Result<()> {
        for deleted in [false, true] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"first".to_vec())?;
            if deleted {
                world.push(0)?;
                world.delete(0, "note.md")?;
            }
            world.interrupt(0, Fault::AfterCommit)?;
            if !deleted {
                assert_eq!(
                    world.rename(0, "note.md", "temp.md").err().as_deref(),
                    Some("Unresolved v3 revision")
                );
            }
            world.write(0, "temp.md", b"edited".to_vec())?;
            let before = world.cursor();
            world.rename(0, "temp.md", "note.md")?;
            assert_eq!(world.cursor(), before);
            world.push(0)?;
            world.pull_all()?;
            assert_eq!(world.cursor(), before + 1);
            for peer in 0..2 {
                assert_eq!(world.files(peer).len(), 1);
                assert_eq!(world.files(peer)["note.md"], b"edited");
            }
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    #[test]
    fn reusing_the_old_name_before_dispatch_keeps_both_files_and_the_moved_identity() -> Result<()>
    {
        for (bytes, interrupt) in [
            (b"initial".as_slice(), false),
            (b"changed", false),
            (b"initial", true),
            (b"changed", true),
        ] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let initial = world.verify_store(0)?;
            world.rename(0, "note.md", "temp.md")?;
            if bytes != b"initial" {
                world.write(0, "temp.md", bytes.to_vec())?;
            }
            world.write(0, "note.md", b"new".to_vec())?;
            world.scan(0)?;
            world.write(0, "note.md", b"newer".to_vec())?;
            if interrupt {
                world.interrupt(0, Fault::AfterCommit)?;
                world.pull(0)?;
            }
            world.push(0)?;
            world.pull_all()?;
            let ids = world.verify_store(0)?;
            assert_eq!(ids["temp.md"], initial["note.md"]);
            assert_ne!(ids["note.md"], initial["note.md"]);
            assert_eq!(world.files(0)["temp.md"], bytes);
            assert_eq!(world.files(0)["note.md"], b"newer");
            assert_eq!(ids, world.verify_store(1)?);
            assert_eq!(world.files(1), world.files(0));
        }
        Ok(())
    }

    #[test]
    fn a_remote_rename_round_trip_does_not_undo_a_local_move_with_edits() -> Result<()> {
        for reuse in [true, false] {
            let world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let initial = world.verify_store(0)?;
            world.rename(0, "note.md", "moved.md")?;
            world.write(0, "moved.md", b"local".to_vec())?;
            if reuse {
                world.write(0, "note.md", b"unrelated".to_vec())?;
                world.scan(0)?;
            }
            world.rename(1, "note.md", "temporary.md")?;
            world.push(1)?;
            world.rename(1, "temporary.md", "note.md")?;
            world.push(1)?;
            world.pull(0)?;
            world.push(0)?;
            world.pull_all()?;
            let files = world.files(0);
            assert_eq!(
                files.get("moved.md").map(Vec::as_slice),
                Some(b"local".as_slice())
            );
            assert_eq!(
                files.get("note.md").map(Vec::as_slice),
                reuse.then_some(b"unrelated".as_slice())
            );
            let ids = world.verify_store(0)?;
            assert_eq!(ids["moved.md"], initial["note.md"]);
            assert_eq!(ids, world.verify_store(1)?);
            assert_eq!(files, world.files(1));
        }
        Ok(())
    }

    #[test]
    fn a_later_remote_edit_follows_a_move_even_if_its_old_name_was_reused() -> Result<()> {
        for fault in [None, Some(Fault::AfterCommit), Some(Fault::AfterWrite)] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let initial = world.verify_store(0)?;
            world.rename(0, "note.md", "temp.md")?;
            world.write(0, "note.md", b"unrelated".to_vec())?;
            world.scan(0)?;
            let path = if fault == Some(Fault::AfterCommit) {
                world.interrupt(0, Fault::AfterCommit)?;
                world.pull(1)?;
                "temp.md"
            } else {
                "note.md"
            };
            if fault == Some(Fault::AfterWrite) {
                world.write(1, path, b"interrupted".to_vec())?;
                world.push(1)?;
                world.interrupt(0, Fault::AfterWrite)?;
            }
            world.write(1, path, b"later".to_vec())?;
            world.push(1)?;
            world.pull(0)?;
            assert_eq!(world.files(0)["note.md"], b"unrelated");
            assert_eq!(world.files(0)["temp.md"], b"later");
            world.push(0)?;
            world.pull_all()?;
            let ids = world.verify_store(0)?;
            assert_eq!(ids["temp.md"], initial["note.md"]);
            assert_ne!(ids["note.md"], initial["note.md"]);
            assert_eq!(ids, world.verify_store(1)?);
            assert_eq!(world.files(1), world.files(0));
        }
        Ok(())
    }

    #[test]
    fn deleting_a_moved_file_does_not_block_a_new_file_at_the_old_name() -> Result<()> {
        for rescan in [false, true] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let initial = world.verify_store(0)?;
            world.rename(0, "note.md", "moved.md")?;
            world.write(0, "note.md", b"replacement".to_vec())?;
            world.scan(0)?;
            world.delete(0, "moved.md")?;
            if rescan {
                world.reopen(0)?;
                world.scan(0)?;
            }
            world.push(0)?;
            world.pull_all()?;
            let files = world.files(0);
            assert_eq!(files.len(), 1);
            assert_eq!(files["note.md"], b"replacement");
            assert_eq!(world.files(1), files);
            assert_eq!(world.verify_store(0)?, initial);
            assert_eq!(world.verify_store(1)?, initial);
        }
        Ok(())
    }

    #[test]
    fn a_remote_save_conflicts_with_the_replacement_of_an_unsent_deletion() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        world.write(0, "note.md", b"initial\n".to_vec())?;
        world.push(0)?;
        world.pull_all()?;
        let initial = world.verify_store(0)?;
        world.rename(0, "note.md", "moved.md")?;
        world.write(0, "note.md", b"replacement\n".to_vec())?;
        world.scan(0)?;
        world.delete(0, "moved.md")?;
        world.write(1, "note.md", b"remote\n".to_vec())?;
        world.push(1)?;
        world.pull(0)?;
        world.push(0)?;
        world.pull_all()?;
        let files = world.files(0);
        assert_eq!(files["note.md"], b"remote\n");
        assert_eq!(files.len(), 2);
        assert!(
            files
                .iter()
                .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"replacement\n")
        );
        assert_eq!(world.files(1), files);
        let ids = world.verify_store(0)?;
        assert_eq!(ids["note.md"], initial["note.md"]);
        assert_eq!(world.verify_store(1)?, ids);
        Ok(())
    }

    #[test]
    fn a_conflicting_edit_cannot_overwrite_a_new_file_at_the_original_name() -> Result<()> {
        for (interrupt, newer) in [(false, false), (true, false), (true, true)] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial\n".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            let initial = world.verify_store(0)?;
            world.rename(0, "note.md", "temp.md")?;
            world.write(0, "temp.md", b"local\n".to_vec())?;
            world.write(0, "note.md", b"unrelated\n".to_vec())?;
            world.scan(0)?;
            world.write(1, "note.md", b"remote\n".to_vec())?;
            world.push(1)?;
            if interrupt {
                world.interrupt(0, Fault::AfterWrite)?;
            }
            if newer {
                world.write(1, "note.md", b"latest\n".to_vec())?;
                world.push(1)?;
            }
            world.pull(0)?;
            world.push(0)?;
            world.pull_all()?;
            let files = world.files(0);
            assert_eq!(files["note.md"], b"unrelated\n");
            assert_eq!(
                files["temp.md"],
                if newer { b"latest\n" } else { b"remote\n" }
            );
            assert_eq!(files.len(), 3);
            assert!(
                files
                    .iter()
                    .any(|(name, bytes)| name.contains("(conflict ") && bytes == b"local\n")
            );
            let ids = world.verify_store(0)?;
            assert_eq!(ids["temp.md"], initial["note.md"]);
            assert_eq!(ids, world.verify_store(1)?);
            assert_eq!(files, world.files(1));
        }
        Ok(())
    }

    #[test]
    fn a_save_after_reversing_an_unconfirmed_rename_waits_for_its_receipt() -> Result<()> {
        for bytes in [b"initial".as_slice(), b"changed"] {
            let mut world = World::new(2, |ids| ids[0])?;
            world.write(0, "note.md", b"initial".to_vec())?;
            world.push(0)?;
            world.pull_all()?;
            world.rename(0, "note.md", "temp.md")?;
            if bytes != b"initial" {
                world.write(0, "temp.md", bytes.to_vec())?;
            }
            world.interrupt(0, Fault::AfterCommit)?;
            assert_eq!(
                world.rename(0, "temp.md", "note.md").err().as_deref(),
                Some("Unresolved v3 revision")
            );
            world.write(0, "note.md", b"last save".to_vec())?;
            assert_eq!(world.cursor(), 2);
            world.push(0)?;
            world.pull_all()?;
            for peer in 0..2 {
                assert_eq!(world.files(peer).len(), 1);
                assert_eq!(world.files(peer)["note.md"], b"last save");
            }
            assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        }
        Ok(())
    }

    #[test]
    fn lost_acknowledgement_cannot_roll_back_a_later_commit() -> Result<()> {
        let mut world = World::new(2, |ids| ids[0])?;
        world.write(0, "first.md", b"first".to_vec())?;
        world.interrupt(0, Fault::AfterCommit)?;
        world.write(1, "second.md", b"second".to_vec())?;
        world.push(1)?;
        assert_eq!(world.cursor(), 2);
        world.push(0)?;
        assert_eq!(world.cursor(), 2);
        world.pull_all()?;
        assert_eq!(world.verify_store(0)?, world.verify_store(1)?);
        Ok(())
    }

    #[test]
    fn revision_numbers_alone_cannot_prove_the_same_server_contents() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        world.write(0, "a.md", b"first".to_vec())?;
        world.write(0, "b.md", b"other".to_vec())?;
        world.push(0)?;
        let device = &world.devices[0];
        let heads = world.remote.borrow().heads()?;
        assert_eq!(heads.len(), 2);
        let verify = |rows: &[serde_json::Value]| {
            device
                .store
                .verify_heads(rows, &device.vault.files.borrow())
        };
        verify(&heads)?;
        let mut forged = heads.clone();
        forged[0]["contentRef"] = heads[1]["contentRef"].clone();
        assert!(verify(&forged).is_err());
        let mut truncated = heads.clone();
        truncated[0]["rootCipherBytes"] = json!(1);
        assert!(verify(&truncated).is_err());
        assert!(verify(&[heads[0].clone(), heads[0].clone()]).is_err());
        device.vault.put("a.md", b"longer".to_vec());
        assert!(verify(&heads).is_err());
        Ok(())
    }

    #[test]
    fn a_tombstone_cannot_retain_a_live_root_even_on_a_new_replica() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        world.write(0, "gone.md", b"first".to_vec())?;
        world.push(0)?;
        let live = world.remote.borrow().heads()?;
        world.delete(0, "gone.md")?;
        world.push(0)?;
        let heads = world.remote.borrow().heads()?;
        assert_eq!(heads[0]["deleted"], true);
        for device in &world.devices {
            let files = device.vault.files.borrow();
            device.store.verify_heads(&heads, &files)?;
            for field in ["contentRef", "rootCipherBytes"] {
                let mut stale = heads.clone();
                stale[0][field] = live[0][field].clone();
                assert!(device.store.verify_heads(&stale, &files).is_err());
                stale[0].as_object_mut().unwrap().remove(field);
                assert!(device.store.verify_heads(&stale, &files).is_err());
            }
        }
        Ok(())
    }

    #[test]
    fn api_rejects_missing_upload_without_creating_a_head() -> Result<()> {
        let world = World::new(2, |ids| ids[0])?;
        let remote = world.remote.borrow();
        let engine = remote.engine.as_ref().unwrap();
        let peer = &world.devices[0];
        let mutation = peer.next_id();
        let request = json!({
            "mutationId": mutation,
            "entryId": peer.next_id(),
            "baseRevision": 0,
            "op": "upsert",
            "transferId": mutation,
            "contentRef": {"rootKind": "block", "rootId": peer.next_id()},
            "encryptedMetadata": json!({
                "version": 2, "nonce": "AAECAwQFBgcICQoL", "ciphertext": "dGVzdA=="
            }).to_string()
        });
        let result = engine.call(
            peer.peer,
            json!({"op":"commit","data":{"mutations":[request]}}),
        )?;
        assert_eq!(result["results"][0]["code"], "invalid_upload");
        assert_eq!(result["cursor"], 0);
        assert!(engine.heads()?.is_empty());
        Ok(())
    }
}
