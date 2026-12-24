//! Shared per-device fault boundaries for controlled and timed simulations.
//! Only a matching injected error or a dropped crash can satisfy a trigger.
use crate::{Device, Error, Result, clock::Clock, session::Request};
use std::{
    cell::Cell,
    future::{pending, poll_fn},
    task::Poll,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub enum Fault {
    AfterWrite,
    #[serde(alias = "lost-commit-reply")]
    AfterCommit,
    #[serde(alias = "disconnect")]
    NetworkError,
    #[serde(alias = "write-failure")]
    WriteError,
    #[serde(alias = "timeout")]
    Timeout,
    #[serde(alias = "disk-full")]
    DiskFull,
    #[serde(alias = "upload-interrupted")]
    UploadInterrupted,
    #[serde(alias = "throttle")]
    Throttle,
}

impl Fault {
    pub fn crashes(self) -> bool {
        matches!(
            self,
            Self::AfterCommit | Self::AfterWrite | Self::UploadInterrupted
        )
    }
}

#[derive(Default)]
pub struct Faults {
    #[cfg(feature = "correctness")]
    pub(crate) pause_at: Cell<Option<crate::control::Boundary>>,
    triggered_ms: Cell<Option<f64>>,
    retry_after: Cell<f64>,
    armed: Cell<Option<(Fault, u8)>>,
    triggered: Cell<Option<Fault>>,
}

impl Faults {
    pub fn arm(&self, fault: Fault, skip: u8) {
        self.armed.set(Some((fault, skip)));
    }

    pub fn disarm(&self) -> Option<(Fault, u8)> {
        self.triggered.take();
        self.armed.take()
    }

    pub fn take_hit(&self) -> Option<Fault> {
        self.triggered.take()
    }

    // Select the request at dispatch. Multiple transfers may reach their
    // half-way point in the same poll, but only one owns the interruption.
    pub(crate) fn claim_upload(&self) -> bool {
        let Some((Fault::UploadInterrupted, skip)) = self.armed.get() else {
            return false;
        };
        self.armed
            .set(skip.checked_sub(1).map(|n| (Fault::UploadInterrupted, n)));
        skip == 0
    }

    pub(crate) async fn stop_upload(&self, clock: &Clock) -> ! {
        self.triggered_ms.set(Some(clock.elapsed()));
        self.triggered.set(Some(Fault::UploadInterrupted));
        #[cfg(feature = "correctness")]
        clock.event(|peer| crate::replay::events::Event::Injected(peer, Fault::UploadInterrupted));
        pending().await
    }

    pub(crate) fn retry_after(&self) -> f64 {
        self.retry_after.get()
    }

    pub async fn hit(&self, point: Fault, clock: &Clock) -> Result<()> {
        let Some((fault, skip)) = self.armed.get() else {
            return Ok(());
        };
        let boundary = match fault {
            Fault::Timeout | Fault::Throttle => Fault::NetworkError,
            Fault::DiskFull => Fault::WriteError,
            fault => fault,
        };
        if point != boundary {
            return Ok(());
        }
        if skip > 0 {
            self.arm(fault, skip - 1);
            return Ok(());
        }
        self.armed.take();
        if fault == Fault::Timeout {
            clock.wait_until(clock.now() + 30_000.).await;
        } else if fault == Fault::Throttle {
            self.retry_after.set(clock.now() + 5_000.);
        }
        self.triggered_ms.set(Some(clock.elapsed()));
        self.triggered.set(Some(fault));
        #[cfg(feature = "correctness")]
        clock.event(|peer| crate::replay::events::Event::Injected(peer, fault));
        if fault.crashes() {
            pending().await
        } else {
            Err(Error::Injected(fault))
        }
    }

    pub async fn inject(
        &self,
        fault: Fault,
        skip: u8,
        work: impl Future<Output = Result<()>>,
    ) -> Result<()> {
        if self.armed.get().is_some() || self.triggered.get().is_some() {
            return Err("another fault is already active on this device".into());
        }
        self.triggered_ms.take();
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

impl Device {
    pub async fn inject(
        &self,
        fault: Fault,
        skip: u8,
        work: impl Future<Output = Result<()>>,
    ) -> Result<f64> {
        let faults = &self.clock.1;
        faults.inject(fault, skip, work).await?;
        faults
            .triggered_ms
            .take()
            .ok_or_else(|| "Missing fault observation".into())
    }

    pub async fn retry_scheduled(&self) -> Result<()> {
        self.transfer(Request::Retry).await
    }
}
