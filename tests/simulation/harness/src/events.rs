//! The virtual event loop runs only work requested by the application or
//! delivered by the server. It never schedules a scan or sync to make progress.
use super::*;
use futures_util::future::join_all;

impl World {
    pub fn start_watching(&self) -> Result<()> {
        for peer in 0..self.devices.len() {
            self.watch(peer)?;
        }
        Ok(())
    }

    pub fn watch(&self, peer: usize) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.transfer(Request::StartWatching))?;
        self.advance_by(0)
    }

    pub fn stop_watching(&self, peer: usize) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.stop_watching())
    }

    /// A transport failure. Only the runtime can initiate a reconnect.
    pub fn drop_connection(&self, peer: usize) -> Result<()> {
        self.devices.get(peer).ok_or("unknown peer")?.disconnect()
    }

    /// Wait through this deadline, finishing any I/O and socket callbacks
    /// triggered by due timers. That I/O can itself advance virtual time.
    pub fn advance_by(&self, milliseconds: u64) -> Result<()> {
        let deadline = self.clock.now() + milliseconds as f64;
        self.drive_events(deadline)?;
        self.clock.advance_to(deadline);
        Ok(())
    }

    /// Drain the online devices' callbacks. Directional fault experiments
    /// and offline devices still require an explicit action.
    pub fn run_until_idle(&self) -> Result<()> {
        self.drive_events(f64::INFINITY)
    }

    fn drive_events(&self, deadline: f64) -> Result<()> {
        for _ in 0..10_000 {
            if self.devices.iter().any(Device::has_events) {
                // A failed listener must not cancel another device after
                // that device has already consumed its notification.
                let results = self.clock.run(join_all(
                    self.devices
                        .iter()
                        .filter(|d| d.has_events())
                        .map(Device::deliver_events),
                ));
                results.into_iter().collect::<Result<()>>()?;
                continue;
            }
            // Use device order to break ties between equal deadlines.
            let next = self
                .devices
                .iter()
                .filter_map(|d| d.next_watch_timer().map(|(kind, due)| (d, kind, due)))
                .min_by(|a, b| a.2.total_cmp(&b.2));
            let Some((device, kind, _)) = next.filter(|(_, _, due)| *due <= deadline) else {
                return Ok(());
            };
            self.clock.run(device.fire_timer(kind))?;
            device.check_failure()?;
        }
        Err("watchers did not settle after 10000 callbacks".into())
    }

    /// A single save followed by time for automatic propagation.
    pub fn write_online(&self, peer: usize, path: &str, bytes: &[u8]) -> Result<()> {
        self.write(peer, path, bytes)?;
        self.run_until_idle()
    }

    /// Simulate a disk edit whose watcher notification never arrived.
    pub fn write_unnoticed(&self, peer: usize, path: &str, bytes: &[u8]) {
        self.devices[peer].vault.put(path, bytes.to_vec());
    }

    /// Preserve both metadata fields that a scan can use for a cache hit.
    pub fn save_same_stat_unnoticed(&self, peer: usize, path: &str, bytes: &[u8]) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        device.vault.save_same_stat(path, bytes)
    }

    /// Move on disk without delivering an event. A later scan or delayed
    /// notification is the first chance for the runtime to learn of it.
    pub fn rename_unnoticed(&self, peer: usize, from: &str, to: &str) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.vault.rename(from, to))
    }

    pub fn delete_unnoticed(&self, peer: usize, path: &str) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.vault.remove(path))
    }

    /// Deliver a delayed rename notification without moving the file again.
    /// Returns false for excluded paths or stale notifications.
    pub fn notify_rename(&self, peer: usize, from: &str, to: &str) -> Result<bool> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        match self.clock.run(device.observe_rename(from, to)) {
            Err(Error::IgnoredEdit) => Ok(false),
            result => result,
        }
    }

    pub fn manual_sync(&self, peer: usize) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(device.transfer(Request::ManualSync))?;
        self.advance_by(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_saves_publish_once_after_the_last_edit() -> Result<()> {
        let world = World::pair()?;
        let ids = world.seed(&[("note.md", b"before")])?;
        world.start_watching()?;
        let before = world.writes();
        world.write(0, "note.md", b"draft")?;
        world.advance_by(50)?;
        world.write(0, "note.md", b"final")?;
        world.advance_by(99)?;
        assert_eq!(world.files(1)["note.md"], b"before");
        assert_eq!(world.writes(), before);
        world.advance_by(1)?;
        assert_eq!(world.expect_files(&[("note.md", b"final")])?, ids);
        assert_eq!(world.cursor(), before.0 + 1);
        let after = world.writes();
        world.run_until_idle()?;
        assert_eq!(world.writes(), after);
        Ok(())
    }

    #[test]
    fn one_listeners_failure_cannot_cancel_another_devices_download() -> Result<()> {
        let world = World::new(3, |ready| ready[0])?;
        let ids = world.seed(&[("note.md", b"before")])?;
        world.start_watching()?;
        let failure = world.devices[2].faults();
        failure.arm(Fault::NetworkError, 0);
        assert_eq!(
            world.write_online(0, "note.md", b"after"),
            Err(Error::Injected(Fault::NetworkError))
        );
        failure.disarm();
        assert_eq!(world.files(1)["note.md"], b"after");
        assert_eq!(world.files(2)["note.md"], b"before");
        world.run_until_idle()?;
        assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
        Ok(())
    }

    #[test]
    fn waiting_cannot_repair_a_missed_file_event() -> Result<()> {
        let world = World::pair()?;
        let ids = world.seed(&[("note.md", b"before")])?;
        world.start_watching()?;
        let before = world.writes();
        world.write_unnoticed(1, "note.md", b"after");
        world.advance_by(60_000)?;
        world.run_until_idle()?;
        assert_eq!(world.files(0)["note.md"], b"before");
        assert_eq!(world.writes(), before);
        world.manual_sync(1)?;
        assert_eq!(world.expect_files(&[("note.md", b"after")])?, ids);
        Ok(())
    }

    #[test]
    fn a_delayed_rename_within_an_excluded_folder_is_not_queued() -> Result<()> {
        let world = World::pair()?;
        world.start_watching()?;
        let before = world.writes();
        let (from, to) = (".private/a.md", ".private/b.md");
        world.write_unnoticed(0, from, b"local");
        world.rename_unnoticed(0, from, to)?;
        assert!(!world.notify_rename(0, from, to)?);
        world.run_until_idle()?;
        assert_eq!(world.files(0)[to], b"local");
        assert!(world.files(1).is_empty());
        assert_eq!(world.writes(), before);
        Ok(())
    }

    #[test]
    fn disk_only_changes_wait_for_a_notification_or_scan() -> Result<()> {
        let world = World::pair()?;
        let ids = world.seed(&[("a.md", b"before"), ("b.md", b"remove")])?;
        world.start_watching()?;
        let before = world.writes();
        world.rename_unnoticed(1, "a.md", "moved.md")?;
        world.delete_unnoticed(1, "b.md")?;
        world.run_until_idle()?;
        assert_eq!(world.writes(), before);
        assert_eq!(world.files(1).len(), 1);
        assert_eq!(world.files(1)["moved.md"], b"before");
        assert_eq!(world.files(0)["a.md"], b"before");
        assert_eq!(world.files(0)["b.md"], b"remove");
        assert!(world.notify_rename(1, "a.md", "moved.md")?);
        world.run_until_idle()?;
        assert_eq!(world.files(0)["moved.md"], b"before");
        world.manual_sync(1)?;
        assert_eq!(
            world.expect_files(&[("moved.md", b"before")])?["moved.md"],
            ids["a.md"]
        );
        Ok(())
    }
}
