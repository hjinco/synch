use super::{Change, Connections, Events, Host, Scheduler, errors};
use crate::realtime::{Notification, Storage};
use serde_json::Value;
use std::rc::Rc;

pub struct ListenerState<'a, S: super::Socket> {
    pub(crate) connections: &'a Connections<S>,
    pub(crate) scheduler: &'a Scheduler,
}

pub trait ListenerHost: Host {
    type Vault;
    fn listener_state(&self) -> ListenerState<'_, Self::Socket>;
    fn unavailable_close(
        &self,
        code: u16,
        reason: &str,
        vault: &Self::Vault,
    ) -> Result<Option<Self::Error>, Self::Error>;
    fn request_pull(&self);
    fn update_storage(&self, storage: &Storage) -> Result<(), Self::Error>;
    fn apply_policy(&self);
    fn presence(&self, value: &Value) -> Result<(), Self::Error>;
    fn cleared(&self, id: &str) -> Result<(), Self::Error>;
}

pub enum Listener<H: ListenerHost> {
    Auto {
        run: H,
        epoch: u64,
        store: crate::scheduler::StoreWatch,
        vault: H::Vault,
    },
    Isolated(Rc<Events<H::Socket>>),
}

impl<H: ListenerHost> Listener<H> {
    fn active(&self) -> Option<&H> {
        match self {
            Self::Auto {
                run, epoch, store, ..
            } if store.current()
                && run.listener_state().connections.epoch() == *epoch
                && run.listener_state().scheduler.schedule.borrow().active() =>
            {
                Some(run)
            }
            _ => None,
        }
    }

    pub fn error(&self, error: &H::Error) -> Result<(), H::Error> {
        if let Self::Isolated(events) = self {
            events.fail(error.clone());
        } else if let Some(run) = self.active() {
            let response = errors::realtime(run.classify(error)?);
            if self.active().is_some() {
                if matches!(response, errors::Response::Surface) {
                    run.listener_state().connections.record_surface(error);
                }
                errors::respond(run, error, response)?;
            }
        }
        Ok(())
    }

    pub fn closed(
        &self,
        code: u16,
        reason: &str,
        fault: Option<&H::Error>,
    ) -> Result<(), H::Error> {
        let (Some(run), Self::Auto { vault, .. }) = (self.active(), self) else {
            return Ok(());
        };
        let unavailable = run.unavailable_close(code, reason, vault)?;
        // Both close translation and error classification can replace the connection.
        if self.active().is_none() {
            return Ok(());
        }
        if let Some(error) = unavailable.as_ref().or(fault) {
            let kind = run.classify(error)?;
            if self.active().is_none() {
                return Ok(());
            }
            if let Some(stop) = errors::terminal(kind.as_ref()) {
                return errors::stop_for(run, error, stop);
            }
        }
        run.listener_state()
            .connections
            .disconnected(run.listener_state().scheduler, run)
    }

    pub fn notify(&self, event: Notification) -> Result<(), H::Error> {
        let Some(run) = self.active() else {
            return Ok(());
        };
        match event {
            Notification::Cursor(_) => run.request_pull(),
            Notification::Storage(status) => run.update_storage(&status)?,
            Notification::Policy(_, status) => {
                if run.listener_state().connections.watching_storage() {
                    run.update_storage(&status)?;
                }
                if self.active().is_some() {
                    run.apply_policy();
                }
            }
            Notification::Presence(value) => run.presence(&value)?,
            Notification::Cleared(id) => run.cleared(&id)?,
            Notification::Availability(enabled) => run
                .listener_state()
                .connections
                .change(run, Change::Availability(enabled))?,
        }
        Ok(())
    }
}
