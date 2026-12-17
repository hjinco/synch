//! Capture a store and its coordinator together, before calling platform code.
use super::{SyncRuntime, activity};
use crate::{
    SessionStore, coordinator,
    operations::{Runtime, config},
    push::blocked,
    scheduler::connection::Socket,
};

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn restore_config<V: config::Vault<Owners: coordinator::Store<Error = S::Error>>>(
        &self,
        host: &impl Runtime<Error = S::Error>,
        ids: Option<Vec<String>>,
        open: impl FnOnce(T, crate::scheduler::StoreWatch) -> V,
    ) -> Result<usize, S::Error> {
        let attachment = self.attachment()?;
        let check = || attachment.watch.check(|| host.store_changed("local work"));
        let vault = open(attachment.store, attachment.watch.clone());
        config::apply(&attachment.state, &vault, ids, check).await
    }

    pub async fn unblock<O: coordinator::Store<Error = S::Error>>(
        &self,
        progress: &impl activity::Host<T, Error = S::Error>,
        socket: &S,
        changes: &blocked::Changes,
        prepare: impl FnOnce(&T) -> (O, u64),
    ) -> Result<(), S::Error> {
        self.activity(progress, activity::Kind::Local, async |_| {
            let attachment = self.attachment()?;
            let (owners, limit) = attachment
                .watch
                .call(T::changed, || Ok(prepare(&attachment.store)))?;
            blocked::unblock(
                &attachment.state,
                &owners,
                attachment.store.tables(),
                socket.negotiated()?.protocol,
                limit,
                changes,
            )
            .await
        })
        .await
    }
}
