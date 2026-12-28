use super::*;
use sync_protocol::realtime::presence_ids;

#[derive(Default)]
pub(super) struct Subscriptions {
    pub storage: Cell<bool>,
    // None disables presence. An empty list still subscribes to availability.
    requested: RefCell<Option<Vec<String>>>,
    sent: RefCell<SentWatch>,
    available: Cell<bool>,
    cleared: Cell<bool>,
}

#[derive(Default)]
enum SentWatch {
    #[default]
    Disabled,
    Watching(Vec<String>),
    // After a send error, retry even if the next request matches the last
    // success. A failed unsubscribe has already cleared local availability.
    Unknown,
}

impl SentWatch {
    fn matches(&self, requested: Option<&[String]>) -> bool {
        match (self, requested) {
            (Self::Disabled, None) => true,
            (Self::Watching(sent), Some(ids)) => {
                sent == ids || (sent.len() == ids.len() && ids.iter().all(|id| sent.contains(id)))
            }
            _ => false,
        }
    }
}

pub enum Change<T> {
    Storage(bool),
    Presence(Option<Vec<String>>),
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
        if self.watches.storage.get() && self.attached(epoch) {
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
            return self.report(io, epoch, &e);
        }
        if enabled && self.attached(epoch) && self.watches.storage.get() {
            io.storage(Some(socket))?;
        }
        Ok(())
    }
    fn watch<H: Host<Socket = S, Error = S::Error>>(&self, io: &H) -> Result<(), S::Error> {
        let Some(socket) = self.session() else {
            return Ok(());
        };
        let epoch = self.epoch.get();
        if !socket.supports_presence() || !self.attached(epoch) {
            return Ok(());
        }
        let w = &self.watches;
        if w.sent.borrow().matches(w.requested.borrow().as_deref()) {
            return Ok(());
        }
        // Sending can synchronously close the socket and reset the watch.
        let ids = w.requested.borrow().clone();
        let result = socket.watch(ids.as_deref());
        if self.attached(epoch) {
            w.sent.replace(match result {
                Ok(()) => ids.map_or(SentWatch::Disabled, SentWatch::Watching),
                Err(_) => SentWatch::Unknown,
            });
        }
        if let Err(e) = result {
            return self.report(io, epoch, &e);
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
            Change::Presence(ids) => {
                let enabled = ids.is_some();
                let was_enabled = w.requested.replace(ids.map(presence_ids)).is_some();
                if was_enabled && !enabled {
                    self.availability(io, false)?;
                    io.reset_presence()?;
                }
                self.watch(io)?;
            }
            Change::Availability(enabled) => self.availability(io, enabled)?,
            change @ (Change::Publish(..) | Change::Clear) => {
                let Some(socket) = self.session() else {
                    return Ok(());
                };
                let epoch = self.epoch.get();
                if w.requested.borrow().is_none()
                    || !w.available.get()
                    || !socket.supports_presence()
                    || !self.attached(epoch)
                {
                    return Ok(());
                }
                let update = match &change {
                    Change::Publish(id, selection) => Some((id.as_str(), selection)),
                    _ if w.cleared.get() => return Ok(()),
                    _ => None,
                };
                if let Err(e) = socket.publish(update) {
                    return self.report(io, epoch, &e);
                }
                if self.attached(epoch) {
                    w.cleared.set(update.is_none());
                }
            }
        }
        Ok(())
    }
}
