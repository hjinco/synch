//! Capture a store and its coordinator together, before calling platform code.
use super::SyncRuntime;
use crate::{
    SessionStore, coordinator,
    operations::{Runtime, config},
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
}
