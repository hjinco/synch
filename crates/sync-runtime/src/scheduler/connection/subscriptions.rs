use super::*;
use crate::realtime::presence_ids;

#[derive(Default)]
pub(super) struct Subscriptions {
    pub storage: Cell<bool>,
    watching: Cell<bool>,
    ids: RefCell<Vec<String>>,
    sent: RefCell<Option<Vec<String>>>,
    available: Cell<bool>,
    cleared: Cell<bool>,
}
pub enum Change<T> {
    Storage(bool),
    Watching(bool),
    Entries(Vec<String>),
    Availability(bool),
    Publish(String, T),
    Clear,
}

impl<S: Socket> Connections<S> {
    fn availability<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        enabled: bool,
    ) -> Result<(), S::Error> {
        if self.watches.available.replace(enabled) != enabled {
            self.watches.cleared.set(false);
            io.availability(enabled)?;
        }
        Ok(())
    }
    pub(super) fn reset_presence<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
    ) -> Result<(), S::Error> {
        self.watches.sent.take();
        self.availability(io, false)?;
        io.reset_presence()
    }
    pub(super) fn restore<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        socket: &S,
    ) -> Result<(), S::Error> {
        let epoch = self.epoch.get();
        self.watches.sent.take();
        self.availability(io, false)?;
        if self.watches.storage.get() && self.epoch.get() == epoch {
            self.storage(io, socket, true)?;
        }
        // Storage notifications can synchronously replace the watch list.
        self.watch(io)
    }
    fn storage<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        socket: &S,
        enabled: bool,
    ) -> Result<(), S::Error> {
        let epoch = self.epoch.get();
        if let Err(e) = socket.storage(enabled) {
            return report(io, &e);
        }
        if enabled && self.epoch.get() == epoch && self.watches.storage.get() {
            io.storage(Some(socket))?;
        }
        Ok(())
    }
    fn watch<H: Host<Socket = S, Error = S::Error>>(&self, io: &H) -> Result<(), S::Error> {
        let Some(socket) = self.session() else {
            return Ok(());
        };
        if !socket.supports_presence() {
            return Ok(());
        }
        let w = &self.watches;
        let ids = w.watching.get().then(|| w.ids.borrow().clone());
        let same = match (&ids, &*w.sent.borrow()) {
            (Some(a), Some(b)) => a.len() == b.len() && a.iter().all(|id| b.contains(id)),
            (None, None) => true,
            _ => false,
        };
        if same {
            return Ok(());
        }
        let epoch = self.epoch.get();
        if let Err(e) = socket.watch(ids.as_deref()) {
            return report(io, &e);
        }
        // Only a successful send on this socket replaces the last watch.
        if self.epoch.get() == epoch {
            w.sent.replace(ids);
        }
        Ok(())
    }
    pub fn change<H: Host<Socket = S, Error = S::Error>>(
        &self,
        io: &H,
        change: Change<S::Selection>,
    ) -> Result<(), S::Error> {
        let w = &self.watches;
        match change {
            Change::Storage(enabled) => {
                if w.storage.replace(enabled) == enabled {
                    return Ok(());
                }
                if !enabled {
                    io.storage(None)?;
                }
                if let Some(socket) = self.session() {
                    self.storage(io, &socket, enabled)?;
                }
            }
            Change::Watching(enabled) => {
                if w.watching.replace(enabled) && !enabled {
                    w.ids.take();
                    self.availability(io, false)?;
                    io.reset_presence()?;
                }
                self.watch(io)?;
            }
            Change::Entries(ids) => {
                w.ids.replace(presence_ids(ids));
                if w.watching.get() {
                    self.watch(io)?;
                }
            }
            Change::Availability(enabled) => self.availability(io, enabled)?,
            change @ (Change::Publish(..) | Change::Clear) => {
                let Some(socket) = self.session() else {
                    return Ok(());
                };
                if !w.watching.get() || !w.available.get() || !socket.supports_presence() {
                    return Ok(());
                }
                let update = match &change {
                    Change::Publish(id, selection) => Some((id.as_str(), selection)),
                    _ if w.cleared.get() => return Ok(()),
                    _ => None,
                };
                let epoch = self.epoch.get();
                if let Err(e) = socket.publish(update) {
                    return report(io, &e);
                }
                if self.epoch.get() == epoch {
                    w.cleared.set(update.is_none());
                }
            }
        }
        Ok(())
    }
}
