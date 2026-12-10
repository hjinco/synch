use super::activity::{Host, Snapshot};
use crate::{
    SessionStore, SyncRuntime,
    coordinator::Coordinator,
    scheduler::connection::Socket,
    store::connection::{self, Store},
};

impl<S: Socket, T: SessionStore<Error = S::Error> + Store<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn close_store(&self) -> Result<(), S::Error> {
        if let Some(store) = self.detach_store() {
            store.close().await?;
        }
        Ok(())
    }

    /// Take ownership of a new handle. Reopening the attached handle validates
    /// its persisted identity again without resetting the cursor or session.
    pub async fn attach_vault(
        &self,
        store: T,
        coordinator: Coordinator,
        // Host decoding errors share the same queue and handle cleanup as binding errors.
        remote: Result<String, S::Error>,
        host: &impl Host<T, Error = S::Error>,
        reconciled: bool,
        cancelled: impl Fn() -> bool,
    ) -> Result<String, S::Error> {
        let _task = self.core.scheduler.session_task();
        let pending = self.core.scheduler.watch_store();
        let _binding = coordinator.binding().await;
        let current = self.coordinator();
        let reused = current.as_ref().is_some_and(|c| c.same_store(&coordinator));
        // An earlier call may have installed this handle while we waited.
        let watch = if reused {
            self.core.scheduler.watch_store()
        } else {
            pending
        };
        let check = || {
            self.check_open().map_err(T::invalid)?;
            if cancelled() {
                return Err(T::invalid("Vault attachment cancelled."));
            }
            watch.check(T::changed)
        };

        let result = async {
            if current.is_some() && !reused {
                return Err(T::invalid(
                    "Close the current store before attaching another vault.",
                ));
            }
            check()?;
            let id = connection::bind(&store, &remote?, check).await?;
            check()?;
            if reused {
                return Ok(id);
            }

            // Keep the store private until all fallible initialization has finished.
            let counts = host.counts(&store).await?;
            check()?;
            host.publish(Snapshot::Vault(counts))?;
            check()?;
            self.set_store(store.clone(), coordinator.clone());
            if !reconciled {
                self.core.invalidate();
            }
            Ok(id)
        }
        .await;

        if result.is_err() && !reused && !coordinator.has_waiting_binding() {
            // A queued caller inherits the handle. Otherwise preserve the
            // initialization error even if releasing the handle also fails.
            let _ = store.close().await;
        }
        result
    }
}
