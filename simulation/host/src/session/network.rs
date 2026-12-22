//! Queue callbacks on the connection that was open at commit time. Weak
//! subscriptions let a crash discard its callbacks along with the runtime.
use super::{Device, Error, Handshake, Link, Result, Socket, Store};
use std::{
    cell::Cell,
    collections::BTreeMap,
    rc::{Rc, Weak},
};
use sync_runtime::{
    realtime::{Notification, Storage},
    scheduler::connection::{ListenerHost, ListenerState},
};

#[derive(Default)]
pub(crate) struct Subscribers(BTreeMap<u64, Weak<Link>>);

impl Subscribers {
    pub(crate) fn publish(&mut self, sender: u64, cursor: u64) {
        self.0.retain(|&peer, weak| {
            let Some(link) = weak.upgrade().filter(|link| !link.closed.get()) else {
                return false;
            };
            if peer != sender {
                // Cursor messages are hints. A single pull sees the latest head.
                link.events.cursor.set(Some(cursor));
            }
            true
        });
    }
}

pub(super) struct Events {
    auth: Handshake<Store, ()>,
    cursor: Cell<Option<u64>>,
    ready: Cell<bool>,
    pull: Cell<bool>,
}

impl Events {
    pub(super) fn new(auth: Handshake<Store, ()>) -> Self {
        Self {
            auth,
            cursor: Cell::default(),
            ready: Cell::default(),
            pull: Cell::default(),
        }
    }
}

impl Device {
    pub(super) fn listen(&self, link: &Rc<Link>) {
        let listener = Rc::downgrade(link);
        let mut remote = self.remote.borrow_mut();
        // A directional drain can replace the scheduled reconnect. Defer
        // that handshake's catch-up until the event loop resumes.
        if link.cursor < remote.cursor {
            link.events.cursor.set(Some(remote.cursor));
        }
        remote.subscribers.0.insert(self.peer, listener.clone());
        self.session.listener.replace(listener);
    }

    fn link(&self) -> Option<Rc<Link>> {
        self.session
            .listener
            .borrow()
            .upgrade()
            .filter(|link| !link.closed.get())
    }

    pub(super) fn connection_ready(&self) {
        if let Some(link) = self.link() {
            link.events.ready.set(true);
        }
    }

    pub(crate) fn disconnect(&self) -> Result<()> {
        let link = self.link().ok_or("No live connection")?;
        link.events
            .auth
            .listener(self.clone(), ())
            .closed(1006, "Connection lost", None)
    }

    pub(crate) fn has_events(&self) -> bool {
        self.link().is_some_and(|link| {
            let events = &link.events;
            events.ready.get() || events.cursor.get().is_some() || events.pull.get()
        })
    }

    pub(crate) async fn deliver_events(&self) -> Result<()> {
        let Some(link) = self.link() else {
            return Ok(());
        };
        let events = &link.events;
        let engine = &self.session.engine;
        if events.ready.take() {
            engine.connected(self).await?;
        }
        if let Some(cursor) = events.cursor.take() {
            events
                .auth
                .listener(self.clone(), ())
                .notify(Notification::Cursor(cursor))?;
        }
        if events.pull.take() {
            engine.request_pull(self).await?;
        }
        self.check_failure()
    }
}

impl ListenerHost for Device {
    type Vault = ();

    fn listener_state(&self) -> ListenerState<'_, Socket> {
        self.session.engine.listener_state()
    }
    fn unavailable_close(&self, _: u16, _: &str, _: &()) -> Result<Option<Error>> {
        Ok(None)
    }
    fn request_pull(&self) {
        if let Some(link) = self.link() {
            link.events.pull.set(true);
        }
    }
    fn update_storage(&self, _: &Storage) -> Result<()> {
        Ok(())
    }
    fn presence(&self, _: &serde_json::Value) -> Result<()> {
        Ok(())
    }
    fn cleared(&self, _: &str) -> Result<()> {
        Ok(())
    }
}
