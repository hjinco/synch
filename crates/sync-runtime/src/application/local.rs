//! Capture a store and its coordinator together, before calling platform code.
use super::{SyncRuntime, activity};
use crate::{
    SessionStore, coordinator,
    local::events,
    operations::{FileHost, FileOperation, Runtime, config},
    push::blocked,
    scheduler::connection::Socket,
};

impl<S: Socket, T: SessionStore<Error = S::Error>> SyncRuntime<S, T> {
    pub async fn observe<
        I: events::Observer<Error = S::Error>,
        O: coordinator::Store<Error = S::Error>,
    >(
        &self,
        path: String,
        change: events::Change,
        check: &dyn Fn() -> Result<(), S::Error>,
        open: impl FnOnce(T) -> Result<(O, I, bool), S::Error>,
    ) -> Result<events::Outcome, S::Error> {
        let (store, state) = self.attachment()?;
        let (owners, io, local_only) = open(store)?;
        events::observe(
            state,
            owners,
            io,
            path,
            change,
            events::Observation {
                local_only,
                gate: self.event_gate(),
                check,
            },
        )
        .await
    }

    pub async fn restore_config<V: config::Vault<Owners: coordinator::Store<Error = S::Error>>>(
        &self,
        host: &impl Runtime<Error = S::Error>,
        ids: Option<Vec<String>>,
        open: impl FnOnce(T) -> V,
    ) -> Result<usize, S::Error> {
        let (store, state) = self.attachment()?;
        let watch = self.core.scheduler.watch_store();
        let check = || watch.check(|| host.store_changed("local work"));
        let vault = open(store);
        config::apply(&state, &vault, ids, check).await
    }

    pub async fn recover_attached<H: FileHost<Error = S::Error>>(
        &self,
        host: &H,
        replay: impl AsyncFnOnce(T, coordinator::Coordinator, FileOperation<H>) -> Result<(), S::Error>,
    ) -> Result<(), S::Error> {
        let Some((store, state)) = self.attached() else {
            return Ok(());
        };
        let watch = self.core.scheduler.watch_store();
        let policy = FileOperation::new(host, store.deferred());
        watch.check(|| host.store_changed("local work"))?;
        replay(store, state, policy).await
    }

    pub async fn unblock<O: coordinator::Store<Error = S::Error>>(
        &self,
        progress: &impl activity::Host<T, Error = S::Error>,
        changes: &blocked::Changes,
        prepare: impl FnOnce(&T) -> (O, u64),
    ) -> Result<(), S::Error> {
        self.activity(progress, activity::Kind::Local, async |_| {
            let (store, state) = self.attachment()?;
            let (owners, limit) = prepare(&store);
            blocked::unblock(&state, &owners, store.tables(), limit, changes).await
        })
        .await
    }
}
