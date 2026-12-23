//! Test interleavings at the filesystem and server edges. An event must
//! actually be reached before the test can interrupt or edit the file.
use super::*;
use std::{future::poll_fn, pin::Pin, task::Poll};
use sync_runtime::application::blocks::TransferChange;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Boundary {
    Download,
    Published(&'static str),
    #[cfg(test)]
    Listing,
    Reading,
    Upload,
    #[cfg(test)]
    Uploaded,
    Commit,
}

impl Faults {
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

/// A cancelled push may leave different work outstanding at each stage.
#[derive(Clone, Copy, Debug)]
pub enum UploadStage {
    Reading,
    Upload,
    Commit,
}

#[derive(Clone, Copy)]
pub enum Transfer {
    Upload,
    Download,
}

pub enum TransferEdit<'a> {
    Rename(&'a str, &'a str),
    Delete(&'a str),
    Reopen,
}

impl World {
    /// Mutate disk while the ciphertext is held. A one-shot client has no
    /// watcher, so it discovers the change on the next local scan.
    pub fn during_transfer(
        &mut self,
        peer: usize,
        transfer: Transfer,
        edit: TransferEdit<'_>,
    ) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        let at = match transfer {
            Transfer::Upload => Boundary::Upload,
            Transfer::Download => Boundary::Download,
        };
        let paused = self.clock.run(async {
            let mut work = std::pin::pin!(device.transfer(Request::SyncOnce));
            device.until(at, work.as_mut()).await?;
            let removed = match edit {
                TransferEdit::Rename(from, to) => {
                    device.vault.rename(from, to).await?;
                    from
                }
                TransferEdit::Delete(path) => {
                    device.vault.remove(path).await?;
                    path
                }
                TransferEdit::Reopen => {
                    return Ok(Some((self.files(peer), device.store.cursor_value())));
                }
            };
            // A disk-only move or deletion can invalidate the source between
            // the upload and its final verification. Rescan before retrying.
            match work.await {
                Err(Error::MissingFile(path))
                    if matches!(transfer, Transfer::Upload) && path == removed =>
                {
                    Ok(())
                }
                outcome => outcome,
            }?;
            Ok::<_, Error>(None)
        })?;
        if let Some((files, cursor)) = paused {
            // The held future has been dropped. Earlier downloads in this
            // same run may already have advanced the local cursor.
            self.reopen(peer)?;
            if self.files(peer) != files || self.devices[peer].store.cursor_value() != cursor {
                return Err("restart changed files or cursor".into());
            }
            return Ok(());
        }
        self.scan(peer)
    }

    /// Drop the push before the requested operation completes. Keep the
    /// vault open so edits can arrive before the next sync or restart.
    pub fn cancel_upload(&self, peer: usize, stage: UploadStage) -> Result<()> {
        let at = match stage {
            UploadStage::Reading => Boundary::Reading,
            UploadStage::Upload => Boundary::Upload,
            UploadStage::Commit => Boundary::Commit,
        };
        self.cancel_at(peer, Request::Push, at)
    }

    /// Stop an active pull after the named file reached disk.
    pub fn cancel_after_install(&self, peer: usize, path: &'static str) -> Result<()> {
        self.cancel_at(peer, Request::Pull, Boundary::Published(path))
    }

    /// Cancel the chosen request at an exact I/O boundary. The device
    /// stays open so a test can model a late edit before reopening it.
    pub(super) fn cancel_at(&self, peer: usize, request: Request, at: Boundary) -> Result<()> {
        let device = self.devices.get(peer).ok_or("unknown peer")?;
        self.clock.run(async {
            let mut work = std::pin::pin!(device.transfer(request));
            device.until(at, work.as_mut()).await
        })
    }

    /// A watcher can apply the move immediately or defer it until the
    /// outstanding upload is resolved. Never swallow unrelated errors.
    pub fn rename_with_pending_upload(&self, peer: usize, from: &str, to: &str) -> Result<()> {
        match self.rename(peer, from, to) {
            Err(Error::Unresolved(sync_runtime::local::events::Unresolved::Revision)) => Ok(()),
            other => other,
        }
    }

    /// Publish local edits, rescanning only if a changed file invalidates the push.
    pub fn settle_edits(&self, peer: usize) -> Result<()> {
        for _ in 0..8 {
            if self.try_push_edits(peer)? {
                return Ok(());
            }
            self.scan(peer)?;
        }
        Err("local edits did not settle after rescanning".into())
    }

    /// Attempt one push. False lets a test edit files before the required rescan.
    pub fn try_push_edits(&self, peer: usize) -> Result<bool> {
        Self::push_completed(self.push(peer))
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
fn an_unreached_transfer_never_edits_the_disk() -> Result<()> {
    let mut world = World::pair()?;
    world.seed(&[("note.md", b"original")])?;
    for direction in [Transfer::Upload, Transfer::Download] {
        let err = world
            .during_transfer(1, direction, TransferEdit::Delete("note.md"))
            .unwrap_err();
        assert!(err.to_string().contains("operation finished before"));
        world.expect_files(&[("note.md", b"original")])?;
    }
    Ok(())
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

#[test]
fn cancellation_requires_the_requested_io_on_the_selected_device() -> Result<()> {
    let world = World::pair()?;
    world.write(0, "note.md", b"draft")?;
    assert!(world.cancel_upload(1, UploadStage::Upload).is_err());
    assert!(world.cancel_after_install(1, "note.md").is_err());
    assert_eq!(world.cursor(), 0);
    world.push(0)?;
    // An installation at another path does not satisfy the interruption.
    assert!(world.cancel_after_install(1, "other.md").is_err());
    world.pull_all()?;
    world.expect_files(&[("note.md", b"draft")])?;
    Ok(())
}
