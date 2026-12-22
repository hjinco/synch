//! One pending fault per device. Timelines can explicitly replace it. A
//! single transfer must reach its requested fault or report why it couldn't.
use super::*;
use std::{
    future::{pending, poll_fn},
    task::Poll,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Fault {
    AfterWrite,
    AfterCommit,
    NetworkError,
    WriteError,
}

impl Fault {
    pub(super) fn crashes(self) -> bool {
        matches!(self, Self::AfterCommit | Self::AfterWrite)
    }
}

#[derive(Default)]
pub(crate) struct Faults {
    #[cfg(test)]
    pub(super) pause_at: Cell<Option<Boundary>>,
    armed: Cell<Option<(Fault, u8)>>,
    triggered: Cell<Option<Fault>>,
}

impl Faults {
    pub(super) fn arm(&self, fault: Fault, skip: u8) {
        self.armed.set(Some((fault, skip)));
    }

    pub(super) fn disarm(&self) -> Option<(Fault, u8)> {
        self.triggered.take();
        self.armed.take()
    }

    pub(super) fn take_hit(&self) -> Option<Fault> {
        self.triggered.take()
    }

    pub(crate) async fn hit(&self, point: Fault) -> Result<()> {
        let Some((fault, skip)) = self.armed.get() else {
            return Ok(());
        };
        if point != fault {
            return Ok(());
        }
        if skip > 0 {
            self.arm(point, skip - 1);
            return Ok(());
        }
        self.armed.take();
        self.triggered.set(Some(point));
        if point.crashes() {
            pending().await
        } else {
            Err(Error::Injected(point))
        }
    }

    async fn inject(
        &self,
        fault: Fault,
        skip: u8,
        work: impl Future<Output = Result<()>>,
    ) -> Result<()> {
        if self.armed.get().is_some() || self.triggered.get().is_some() {
            return Err("another fault is already active on this device".into());
        }
        self.arm(fault, skip);
        let _guard = Disarm(self);
        let mut work = std::pin::pin!(work);
        let result = poll_fn(|cx| {
            let poll = work.as_mut().poll(cx);
            if fault.crashes() && self.triggered.get() == Some(fault) && poll.is_pending() {
                // Drop this session's work before opening a replacement.
                Poll::Ready(Ok(()))
            } else {
                poll
            }
        })
        .await;
        if self.take_hit() != Some(fault) {
            result?;
            return Err(format!("missed fault {fault:?} after skipping {skip}").into());
        }
        match result {
            Err(Error::Injected(actual)) if actual == fault && !fault.crashes() => Ok(()),
            Err(error) => Err(error),
            Ok(()) if fault.crashes() => Ok(()),
            Ok(()) => Err(format!("operation ignored {fault:?}").into()),
        }
    }
}

struct Disarm<'a>(&'a Faults);

impl Drop for Disarm<'_> {
    fn drop(&mut self) {
        self.0.disarm();
    }
}

impl World {
    /// Interrupt the next commit on push, or the next download on pull.
    pub fn interrupt(&mut self, peer: usize, fault: Fault) -> Result<()> {
        let request = match fault {
            Fault::AfterCommit => Request::Push,
            Fault::AfterWrite | Fault::NetworkError | Fault::WriteError => Request::Pull,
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
        self.clock
            .run(device.clock.1.inject(fault, skip, device.transfer(request)))?;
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
    fn a_failed_second_write_retries_without_losing_the_first_download() -> Result<()> {
        let mut world = World::pair()?;
        world.write(1, "one.md", "first")?;
        world.write(1, "two.md", "second")?;
        world.push(1)?;
        let before = world.writes();
        world.interrupt_on(0, Request::Pull, Fault::WriteError, 1)?;
        assert_eq!(world.files(0).len(), 1);
        world.retry(0)?;
        world.expect_files(&[("one.md", b"first"), ("two.md", b"second")])?;
        assert_eq!(world.writes(), before);
        world.expect_stable()?;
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
        let control = &world.devices[0].clock.1;
        world.clock.run(async {
            let fault = Fault::NetworkError;
            let unexpected = Error::StaleFile;
            let result = control
                .inject(fault, 0, async { Err(unexpected.clone()) })
                .await;
            assert_eq!(result, Err(unexpected));
            let swallowed = control
                .inject(fault, 0, async {
                    let _ = control.hit(fault).await;
                    Ok(())
                })
                .await;
            assert!(swallowed.is_err());
            {
                let mut waiting = std::pin::pin!(control.inject(fault, 0, pending()));
                assert!(futures_util::poll!(&mut waiting).is_pending());
                assert!(control.inject(fault, 0, async { Ok(()) }).await.is_err());
            }
            control.inject(fault, 0, control.hit(fault)).await
        })
    }
}
