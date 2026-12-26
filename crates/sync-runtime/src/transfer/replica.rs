//! A pull-only replica holds an exclusive session lease while its isolated socket is open.
use super::{Replica, dispatch};
use crate::{
    SessionStore, SyncRuntime,
    driver::{
        connection::{Socket, check_session, isolated},
        lifecycle::ReadOnly,
    },
    session::PENDING_CHANGES,
};

impl<S: Socket, T> SyncRuntime<S, T> {
    /// Reserve synchronously so another caller cannot start a session before
    /// the executor polls the first store read. Dropping the future releases the slot.
    pub(crate) fn pull_only<I: Replica<T, Socket = S, Error = S::Error>>(
        &self,
        io: I,
    ) -> Result<impl Future<Output = Result<(), S::Error>> + use<S, T, I>, S::Error>
    where
        T: SessionStore<Error = S::Error>,
    {
        let scheduler = &self.session.scheduler;
        let busy = self.links.connecting() || scheduler.sockets.busy() || scheduler.sync_busy();
        let lease = ReadOnly::reserve(scheduler.schedule.clone(), busy).map_err(I::invalid)?;
        let watch = scheduler.watch_store();
        let attachment = self.attached();
        let rules = self.session.file_version();
        Ok(scheduler.drains.submit(move || async move {
            lease.check_open().map_err(I::invalid)?;
            check_session::<I>(&watch)?;
            let attachment =
                attachment.ok_or_else(|| I::invalid("Sync store is not initialized."))?;
            let pending = sync_vault_store::has_local_changes(attachment.store.tables())
                .await
                .map_err(Into::into)?;
            check_session::<I>(&attachment.watch)?;
            if pending {
                return Err(I::invalid(PENDING_CHANGES));
            }
            lease.check_open().map_err(I::invalid)?;
            isolated(
                &io,
                &attachment.watch,
                async || attachment.store.cursor().await,
                true,
                async |socket| {
                    dispatch::pull_replica(&io, &attachment, rules, socket, &watch).await
                },
            )
            .await
        }))
    }
}
