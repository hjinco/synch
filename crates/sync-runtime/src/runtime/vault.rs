use super::activity::{Host, Snapshot};
use crate::{
    SessionStore, SyncRuntime, driver::connection::Socket, execution::coordinator::Coordinator,
    session::Attachment,
};
use sync_vault_store::connection::{self, Store};

impl<S: Socket, T> SyncRuntime<S, T> {
    pub(crate) fn set_store(&self, store: T, coordinator: Coordinator) {
        let changed = !self
            .coordinator()
            .is_some_and(|current| current.same_store(&coordinator));
        self.store.replace(Some((store, coordinator)));
        if changed {
            self.change_store();
        }
    }

    pub fn store(&self) -> Option<T>
    where
        T: Clone,
    {
        self.store.borrow().as_ref().map(|(store, _)| store.clone())
    }

    pub(crate) fn coordinator(&self) -> Option<Coordinator> {
        self.store
            .borrow()
            .as_ref()
            .map(|(_, state)| state.clone().with_trace(self.trace_observer().scope()))
    }

    pub(crate) fn detach_store(&self) -> Option<T> {
        let Some((store, _)) = self.store.take() else {
            // A close also cancels a first attachment still reading the store.
            self.session.scheduler.change_store();
            return None;
        };
        self.change_store();
        Some(store)
    }

    fn change_store(&self) {
        self.cycles.invalidate();
        self.activities.borrow_mut().invalidate();
        self.session.change_store();
    }
}

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub fn attached(&self) -> Option<Attachment<T>> {
        self.store
            .borrow()
            .clone()
            .map(|(store, state)| Attachment {
                store,
                state: state.with_trace(self.trace_observer().scope()),
                watch: self.session.scheduler.watch_store(),
            })
    }

    pub(crate) fn attachment(&self) -> Result<Attachment<T>, S::Error> {
        self.attached().ok_or_else(T::missing)
    }

    /// A detach and reattach of the same object also invalidates an outstanding read.
    pub async fn read_attached<V>(
        &self,
        read: impl AsyncFnOnce(T) -> Result<V, S::Error>,
    ) -> Result<Option<V>, S::Error> {
        let Some(attachment) = self.attached() else {
            return Ok(None);
        };
        attachment
            .watch
            .during(T::changed, async || read(attachment.store).await)
            .await
            .map(Some)
    }
}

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
        let _task = self.session.scheduler.session_task();
        let pending = self.session.scheduler.watch_store();
        let _binding = coordinator.binding().await;
        let current = self.coordinator();
        let reused = current.as_ref().is_some_and(|c| c.same_store(&coordinator));
        // An earlier call may have installed this handle while we waited.
        let watch = if reused {
            self.session.scheduler.watch_store()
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
                self.session.invalidate();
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
