//! Test interleavings at the filesystem and server edges. An event must
//! actually be reached before the test can interrupt or edit the file.
use super::*;
use std::{future::poll_fn, pin::Pin, task::Poll};
#[cfg(test)]
use sync_runtime::application::blocks::TransferChange;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Boundary {
    Download,
    #[cfg(test)]
    Published(&'static str),
    #[cfg(test)]
    Listing,
    #[cfg(test)]
    Reading,
    #[cfg(test)]
    Upload,
    #[cfg(test)]
    Uploaded,
    #[cfg(test)]
    Commit,
}

impl Faults {
    #[cfg(test)]
    pub(crate) async fn published(&self, path: &str) {
        if let Some(at @ Boundary::Published(name)) = self.pause_at.get()
            && path == name
        {
            self.pause(at).await;
        }
    }

    pub(crate) async fn pause(&self, at: Boundary) {
        if self.pause_at.get() == Some(at) {
            self.pause_at.take();
            let mut first = true;
            poll_fn(|cx| {
                if std::mem::take(&mut first) {
                    cx.waker().wake_by_ref();
                    Poll::Pending
                } else {
                    Poll::Ready(())
                }
            })
            .await
        }
    }
}

// Arm the marker only while polling the chosen future. A sibling task
// sharing this clock cannot consume it, even when the waiter is dropped.
struct Marker<'a>(&'a Cell<Option<Boundary>>);

impl Drop for Marker<'_> {
    fn drop(&mut self) {
        self.0.take();
    }
}

impl Device {
    pub(super) async fn until<T>(
        &self,
        at: Boundary,
        mut work: Pin<&mut impl Future<Output = Result<T>>>,
    ) -> Result<()> {
        let marker = &self.clock.1.pause_at;
        poll_fn(|cx| {
            if marker.get().is_some() {
                return Poll::Ready(Err("another boundary is active on this device".into()));
            }
            marker.set(Some(at));
            let _guard = Marker(marker);
            let progress = work.as_mut().poll(cx);
            if marker.get().is_none() && progress.is_pending() {
                return Poll::Ready(Ok(()));
            }
            progress
                .map(|result| result.and(Err(format!("operation finished before {at:?}").into())))
        })
        .await
    }
}

#[cfg(test)]
impl World {
    /// Cancel the chosen request at an exact I/O boundary. The device
    /// stays open so a test can model a late edit before reopening it.
    pub(super) fn cancel_at(&self, peer: usize, request: Request, at: Boundary) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(async {
            let mut work = std::pin::pin!(device.transfer(request));
            device.until(at, work.as_mut()).await
        })
    }

    // A watcher can apply the move immediately or defer it until the
    // outstanding upload is resolved. Never swallow unrelated errors.
    pub(super) fn move_during_upload(&self, from: &str, to: &str) -> Result<()> {
        match self.rename(0, from, to) {
            Err(Error::Unresolved(sync_runtime::local::events::Unresolved::Revision)) => Ok(()),
            other => other,
        }
    }

    pub(super) fn settle_edits(&self) -> Result<()> {
        for _ in 0..8 {
            if self.try_push_edits()? {
                return Ok(());
            }
            self.scan(0)?;
        }
        Err("local edits did not settle after rescanning".into())
    }

    pub(super) fn try_push_edits(&self) -> Result<bool> {
        Self::push_completed(self.push(0))
    }

    pub(super) fn push_completed(result: Result<()>) -> Result<bool> {
        match result {
            Err(Error::Invalidated(
                TransferChange::UploadSource | TransferChange::LocalMetadata,
            )) => Ok(false),
            other => other.map(|_| true),
        }
    }
}

#[test]
fn a_dropped_waiter_does_not_own_a_later_upload() -> Result<()> {
    let mut world = World::pair()?;
    let device = &world.devices[1];
    world.clock.run(async {
        let mut work = std::pin::pin!(std::future::pending::<Result<()>>());
        let mut waiting = std::pin::pin!(device.until(Boundary::Commit, work.as_mut()));
        assert!(futures_util::poll!(&mut waiting).is_pending());
    });
    assert!(world.cancel_at(1, Request::Push, Boundary::Commit).is_err());
    world.write(1, "note.md", "interrupted")?;
    world.cancel_at(1, Request::Push, Boundary::Commit)?;
    assert_eq!(world.cursor(), 0);
    world.reopen(1)?;
    world.sync_in_order(1, 0)?;
    world.expect_files(&[("note.md", b"interrupted")])?;
    Ok(())
}
