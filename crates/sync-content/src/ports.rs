//! Host file access and hashing share a buffer type. Stage callbacks only
//! depend on the error type and can run without access to file contents.
#![allow(async_fn_in_trait)]
use sync_platform::Bytes;

pub trait Hash {
    type Error;
    type Bytes: Bytes + Clone;

    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;

    /// A worker that can outlive this future takes the hold with its input.
    async fn hash_held(
        &self,
        bytes: Self::Bytes,
        _hold: sync_resources::memory::Hold,
    ) -> Result<(String, Self::Bytes), Self::Error> {
        self.hash(bytes).await
    }
}

pub trait Read: Hash {
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;

    /// Keep admission through a late disk or host read on cancellation.
    async fn read_held(
        &self,
        path: &str,
        _hold: sync_resources::memory::Hold,
    ) -> Result<Self::Bytes, Self::Error> {
        self.read(path).await
    }
}

pub trait Stages<E> {
    type Transfer: Clone;
    async fn begin(&self, transfer: &Self::Transfer, stage: &str) -> Result<(), E>;
    fn end(&self, transfer: &Self::Transfer, stage: &str, ok: bool) -> Result<(), E>;

    /// Wait for admission before polling file or crypto work.
    async fn run_stage<T>(
        &self,
        transfer: &Self::Transfer,
        stage: &str,
        work: impl Future<Output = Result<T, E>>,
        success: impl FnOnce(&T) -> bool,
    ) -> Result<T, E> {
        self.begin(transfer, stage).await?;
        self.finish_stage(transfer, stage, work.await, success)
    }

    /// Always close the stage. A diagnostic failure must preserve the original
    /// operation error so callers can still recognize retries and conflicts.
    fn finish_stage<T>(
        &self,
        transfer: &Self::Transfer,
        stage: &str,
        result: Result<T, E>,
        success: impl FnOnce(&T) -> bool,
    ) -> Result<T, E> {
        let recorded = self.end(transfer, stage, result.as_ref().is_ok_and(success));
        let value = result?;
        recorded?;
        Ok(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures_util::FutureExt;
    use std::cell::Cell;

    // Stage diagnostics can be exercised without a file reader or a queue.
    struct Trace(Cell<Option<bool>>);
    impl Stages<&'static str> for Trace {
        type Transfer = ();
        async fn begin(&self, _: &(), stage: &str) -> Result<(), &'static str> {
            if stage == "blocked" {
                return Err("cancelled");
            }
            Ok(())
        }
        fn end(&self, _: &(), _: &str, ok: bool) -> Result<(), &'static str> {
            assert!(self.0.replace(Some(ok)).is_none());
            Err("recording failed")
        }
    }

    #[test]
    fn denied_work_is_never_polled_or_closed() {
        let trace = Trace(Cell::default());
        let work = async { panic!("work started without admission") };
        let result = trace
            .run_stage::<()>(&(), "blocked", work, |_| true)
            .now_or_never();
        assert_eq!(result, Some(Err("cancelled")));
        assert_eq!(trace.0.get(), None);
    }

    #[test]
    fn stage_failure_takes_precedence_over_recording_failure() {
        for (work, recorded, error) in [
            (Err("worker failed"), false, "worker failed"),
            (Ok(false), false, "recording failed"),
            (Ok(true), true, "recording failed"),
        ] {
            let trace = Trace(Cell::default());
            let result = trace
                .run_stage(&(), "verify", async { work }, |ok| *ok)
                .now_or_never();
            assert_eq!(result, Some(Err(error)));
            assert_eq!(trace.0.get(), Some(recorded));
        }
    }
}
