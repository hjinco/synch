use crate::{
    coordinator::Coordinator,
    operations::{FileSelection, Operations},
    scheduler::{
        self, Timer,
        connection::{Connections, Host, Isolated, Socket},
    },
};
use std::{cell::RefCell, rc::Rc};

pub trait SessionHost<S: Socket>:
    Host<Socket = S, Error = S::Error> + scheduler::Runtime<Error = S::Error, Session = S>
{
    fn invalid(message: &'static str) -> S::Error;
    fn cancel_history(&self);
    fn cancel_replica(&self);
}

/// One session owns its queues and socket across starts, stops and store changes.
/// The host owns the store handle and may close it after shutdown has drained.
pub struct SyncRuntime<S: Socket, T> {
    pub core: Operations,
    pub links: Connections<S>,
    rules: RefCell<Option<(String, Rc<FileSelection>)>>,
    store: RefCell<Option<(T, Coordinator)>>,
}

impl<S: Socket, T> Default for SyncRuntime<S, T> {
    fn default() -> Self {
        Self {
            core: Operations::default(),
            links: Connections::default(),
            rules: RefCell::default(),
            store: RefCell::new(None),
        }
    }
}

impl<S: Socket, T> SyncRuntime<S, T> {
    pub fn set_store(&self, store: T, coordinator: Coordinator) {
        if !self
            .coordinator()
            .is_some_and(|current| current.same_store(&coordinator))
        {
            self.change_store();
        }
        self.store.replace(Some((store, coordinator)));
    }

    pub fn store(&self) -> Option<T>
    where
        T: Clone,
    {
        self.store.borrow().as_ref().map(|(store, _)| store.clone())
    }

    pub fn coordinator(&self) -> Option<Coordinator> {
        self.store.borrow().as_ref().map(|(_, state)| state.clone())
    }

    pub fn detach_store(&self) -> Option<T> {
        let (store, _) = self.store.take()?;
        self.change_store();
        Some(store)
    }

    fn change_store(&self) {
        self.core.change_store();
    }

    // Settings can change in place. Cache the parsed snapshot by value.
    pub fn rules(&self, key: String) -> Result<Rc<FileSelection>, serde_json::Error> {
        if let Some((previous, rules)) = self.rules.borrow().as_ref()
            && previous == &key
        {
            return Ok(rules.clone());
        }
        let rules = Rc::new(FileSelection::new(serde_json::from_str(&key)?));
        self.rules.replace(Some((key, rules.clone())));
        Ok(rules)
    }

    pub async fn start<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        let started = self
            .core
            .schedule
            .borrow_mut()
            .start()
            .map_err(H::invalid)?;
        if started {
            self.links.ensure(&self.core, host).await?;
        }
        self.core.refresh_polling(host);
        Ok(started)
    }

    pub async fn resume(&self, host: &impl SessionHost<S>, replace: bool) -> Result<(), S::Error> {
        self.links.resume(&self.core, host, replace).await?;
        if !replace {
            self.core.refresh_polling(host);
        }
        Ok(())
    }

    pub async fn apply_policy(&self, host: &impl SessionHost<S>) -> Result<(), S::Error> {
        self.core
            .track_session(async {
                if self.links.policy(&self.core, host).await? {
                    self.core.run_sync(host, false).await?;
                }
                Ok(())
            })
            .await
    }

    pub async fn with_session<I: Isolated<Socket = S, Error = S::Error>, TOut>(
        &self,
        host: &impl SessionHost<S>,
        history: Option<I>,
        work: impl AsyncFnOnce(S) -> Result<TOut, S::Error>,
    ) -> Result<TOut, S::Error> {
        self.core
            .track_session(self.links.with_session(&self.core, host, history, work))
            .await
    }

    pub fn stop<H: SessionHost<S>>(&self, host: &H, all: bool) -> Result<(), S::Error> {
        self.core.stop_sync(host);
        if all {
            host.cancel_history();
        }
        self.links.stop(host)
    }

    pub fn stop_if_active<H: SessionHost<S>>(&self, host: &H) -> Result<bool, S::Error> {
        if !self.core.schedule.borrow().active() {
            return Ok(false);
        }
        self.stop(host, true)?;
        Ok(true)
    }

    pub fn shutdown<H: SessionHost<S>, R: AsyncFnOnce() -> Result<(), S::Error>>(
        self: Rc<Self>,
        host: H,
        release: R,
    ) -> impl Future<Output = Result<(), S::Error>> + use<S, T, H, R> {
        let runtime = self.clone();
        self.core.shutdown(
            move || {
                host.cancel_replica();
                std::future::ready(runtime.stop(&host, true))
            },
            release,
        )
    }

    pub async fn tick<H: SessionHost<S>>(&self, host: &H, timer: Timer) -> Result<(), S::Error> {
        match timer {
            Timer::Push => self.core.push_due(host).await?,
            Timer::SyncRetry => self.core.retry_due(host).await?,
            Timer::Reconnect => self.links.ensure(&self.core, host).await?,
            Timer::Poll => self.core.track_session(self.core.poll_sources(host)).await,
        }
        Ok(())
    }
}
