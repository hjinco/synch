//! One local executor per command. Keep it alive through session disposal so
//! detached transfers can finish before the vault lock is released.
use futures_executor::{LocalPool, LocalSpawner};
use futures_util::task::LocalSpawnExt;
use std::time::Instant;

#[derive(Clone)]
pub struct LocalTasks<E> {
    closed: fn() -> E,
    congested: fn(&E) -> bool,
    spawner: LocalSpawner,
    origin: Instant,
}

#[derive(Default)]
pub struct Executor(LocalPool);

impl Executor {
    pub fn tasks<E>(&self, closed: fn() -> E, congested: fn(&E) -> bool) -> LocalTasks<E> {
        LocalTasks {
            closed,
            congested,
            spawner: self.0.spawner(),
            origin: Instant::now(),
        }
    }

    pub fn run<T>(&mut self, command: impl Future<Output = T>) -> T {
        self.0.run_until(command)
    }
}

impl<E> LocalTasks<E> {
    /// The sender can cross threads, while the ledger stays local. Drop it
    /// after the final byte owner, including on cancellation and panic.
    pub(crate) fn hold_until_drop(
        &self,
        hold: sync_resources::memory::Hold,
    ) -> tokio::sync::oneshot::Sender<()> {
        let (signal, finished) = tokio::sync::oneshot::channel();
        self.spawn(async move {
            let _ = finished.await;
            drop(hold);
        });
        signal
    }

    pub fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.spawner
            .spawn_local(task)
            .expect("session executor has exited");
    }
}

// A one-shot command can run without a per-file progress sink.
impl<E: Clone + 'static> sync_platform::Executor for LocalTasks<E> {
    fn now(&self) -> f64 {
        self.origin.elapsed().as_secs_f64() * 1000.0
    }
    fn spawn(&self, task: impl Future<Output = ()> + 'static) {
        self.spawn(task)
    }
}

impl<E: Clone + 'static> sync_resources::transfer::Host for LocalTasks<E> {
    type Error = E;
    type Log = ();
    fn closed(&self) -> E {
        (self.closed)()
    }
    fn congested(&self, error: &E) -> bool {
        (self.congested)(error)
    }
    async fn begin(_: &(), _: &str) -> Result<(), E> {
        Ok(())
    }
    fn end(_: &(), _: &str, _: bool) -> Result<(), E> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_resources::transfer::Driver;

    #[test]
    fn native_executor_drives_detached_transfers_through_shutdown() {
        let mut executor = Executor::default();
        let driver = Driver::new(executor.tasks(|| "closed", |_| false));
        executor.run(async {
            let bytes = driver
                .download((), async { Ok(vec![1, 2, 3]) })
                .await
                .unwrap();
            assert_eq!(bytes, [1, 2, 3]);
            driver.close().await;
            assert_eq!(
                driver.download((), async { Ok(vec![0]) }).await,
                Err("closed")
            );
        });
    }
}
