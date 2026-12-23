//! One pending fault per device. Timelines can explicitly replace it. A
//! single transfer must reach its requested fault or report why it couldn't.
use super::*;
#[cfg(test)]
use std::future::pending;

impl World {
    /// With one download pending, save to disk before its bytes arrive.
    /// Simulate a missed notification and restart at the first publication.
    pub fn interrupt_download_with_edit(
        &mut self,
        peer: usize,
        path: &str,
        bytes: &[u8],
    ) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(async {
            let mut pull = std::pin::pin!(device.transfer(Request::Pull));
            device.until(Boundary::Download, pull.as_mut()).await?;
            device.vault.file(path)?;
            self.write_unnoticed(peer, path, bytes);
            let install = async {
                pull.await?;
                // A changed file can defer the install to a later pull. In
                // that case the edit must still be intact on disk.
                if device.vault.file(path)?.bytes.as_slice() != bytes {
                    return Err(format!(
                        "peer {peer} lost local edit at {path} before publication"
                    )
                    .into());
                }
                device.transfer(Request::Pull).await
            };
            device.faults().inject(Fault::AfterWrite, 0, install).await
        })?;
        self.reopen(peer)
    }

    /// Interrupt the next commit on push, or the next download on pull.
    pub fn interrupt(&mut self, peer: usize, fault: Fault) -> Result<()> {
        let request = match fault {
            Fault::AfterCommit | Fault::UploadInterrupted => Request::Push,
            Fault::AfterWrite
            | Fault::NetworkError
            | Fault::WriteError
            | Fault::Timeout
            | Fault::DiskFull
            | Fault::Throttle => Request::Pull,
        };
        self.interrupt_on(peer, request, fault, 0)
    }

    /// Skip only matching events on this device. A crash reopens the vault.
    /// An I/O error leaves the scheduler's failed batch available to retry.
    pub fn interrupt_on(
        &mut self,
        peer: usize,
        request: Request,
        fault: Fault,
        skip: u8,
    ) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(
            device
                .faults()
                .inject(fault, skip, device.transfer(request)),
        )?;
        if fault.crashes() {
            self.reopen(peer)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_upload_experiment_after_restart_cannot_trigger_a_download() -> Result<()> {
        let mut world = World::pair()?;
        world.seed(&[("note.md", b"base")])?;
        world.write(0, "note.md", "other")?;
        world.push(0)?;
        world.reopen(1)?;
        let result = world.interrupt_on(1, Request::Push, Fault::AfterWrite, 0);
        assert!(result.unwrap_err().to_string().contains("missed fault"));
        assert_eq!(world.files(1)["note.md"], b"base");
        world.sync_once(1)?;
        world.expect_files(&[("note.md", b"other")])?;
        Ok(())
    }

    #[test]
    fn a_missed_download_cannot_change_the_file_or_interrupt_a_later_pull() -> Result<()> {
        let mut world = World::pair()?;
        world.seed(&[("note.md", b"base")])?;
        let result = world.interrupt_download_with_edit(1, "note.md", b"unscheduled");
        assert!(result.unwrap_err().to_string().contains("before Download"));
        world.expect_files(&[("note.md", b"base")])?;
        world.write(0, "note.md", b"updated")?;
        world.sync_in_order(0, 1)?;
        world.expect_files(&[("note.md", b"updated")])?;
        Ok(())
    }

    #[test]
    fn a_missed_interruption_cannot_fire_on_a_later_sync() -> Result<()> {
        let mut world = World::pair()?;
        assert!(
            world
                .interrupt_on(2, Request::Push, Fault::AfterCommit, 0)
                .is_err()
        );
        assert!(
            world
                .interrupt_on(1, Request::Push, Fault::AfterCommit, 0)
                .is_err()
        );
        world.write(1, "note.md", "first")?;
        assert!(
            world
                .interrupt_on(1, Request::Push, Fault::AfterCommit, 1)
                .is_err()
        );
        world.write(1, "note.md", "last")?;
        world.sync_in_order(1, 0)?;
        world.expect_files(&[("note.md", b"last")])?;
        Ok(())
    }

    #[test]
    fn a_failed_timeline_releases_unused_faults() -> Result<()> {
        let mut world = World::pair()?;
        world.seed(&[("note.md", b"first")])?;
        let step = |event| Step {
            peer: 0,
            delay: 1,
            event,
        };
        let steps = vec![
            step(Event::Arm(Fault::NetworkError, 0)),
            step(Event::Create("note.md".into(), b"would overwrite".to_vec())),
        ];
        assert!(world.play(steps, &mut Activity::default(), true).is_err());
        world.write(0, "note.md", "last")?;
        world.sync_in_order(0, 1)?;
        world.expect_files(&[("note.md", b"last")])?;
        Ok(())
    }

    #[test]
    fn only_the_requested_failure_counts_as_an_interruption() -> Result<()> {
        let world = World::pair()?;
        let control = world.devices[0].faults();
        world.clock.run(async {
            let fault = Fault::NetworkError;
            let unexpected = Error::StaleFile;
            let result = control
                .inject(fault, 0, async { Err(unexpected.clone()) })
                .await;
            assert_eq!(result, Err(unexpected));
            let swallowed = control
                .inject(fault, 0, async {
                    let _ = control.hit(fault, &world.clock).await;
                    Ok(())
                })
                .await;
            assert!(swallowed.is_err());
            {
                let mut waiting = std::pin::pin!(control.inject(fault, 0, pending()));
                assert!(futures_util::poll!(&mut waiting).is_pending());
                assert!(control.inject(fault, 0, async { Ok(()) }).await.is_err());
            }
            control
                .inject(fault, 0, control.hit(fault, &world.clock))
                .await
        })
    }
}
