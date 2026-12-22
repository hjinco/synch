//! Test interleavings at the filesystem and server edges. An event must
//! actually be reached before the test can interrupt or edit the file.
use super::*;
use std::pin::Pin;
use sync_runtime::application::blocks::TransferChange;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Boundary {
    Published(&'static str),
    Listing,
    Reading,
    Upload,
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

impl Device {
    pub(super) async fn until<T>(
        &self,
        at: Boundary,
        mut work: Pin<&mut impl Future<Output = Result<T>>>,
    ) -> Result<()> {
        let marker = &self.clock.1.pause_at;
        assert!(marker.replace(Some(at)).is_none());
        poll_fn(|cx| {
            let progress = work.as_mut().poll(cx);
            if marker.get().is_none() && progress.is_pending() {
                return Poll::Ready(Ok(()));
            }
            progress.map(|result| {
                marker.take();
                result.and(Err(format!("operation finished before {at:?}").into()))
            })
        })
        .await
    }
}

impl World {
    pub(super) fn stop_upload(&self, at: Boundary) -> Result<()> {
        let device = &self.devices[0];
        self.clock.run(async {
            let mut push = std::pin::pin!(device.drain(true));
            device.until(at, push.as_mut()).await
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
