use super::*;
use crate::{driver::connection::Host, runtime::SessionHost};

type Socket = Rc<replica::Server>;
impl Device {
    pub(super) fn record_work(&self, work: &str, socket: &Socket) {
        assert!(Rc::ptr_eq(socket, &self.engine.links.session().unwrap()));
        self.live.events.borrow_mut().push(work.into());
        self.live.callback(work);
    }

    // Tests drive the ready callback explicitly so they can suspend the handshake.
    // JavaScript also tests reentrant callbacks while the handshake still owns the socket.
    pub(super) async fn finish_connection(&self) -> Result<()> {
        if self.live.ready.take() {
            self.engine.session.scheduler.connected(self).await?;
        }
        Ok(())
    }
    pub(super) async fn fire_reconnect(&self) {
        assert_eq!(
            self.engine.session.scheduler.timers.delay(Timer::Reconnect),
            Some(500.)
        );
        self.engine
            .tick(
                self,
                self.engine.session.scheduler.timers.tick(Timer::Reconnect),
            )
            .await
            .unwrap();
        self.finish_connection().await.unwrap();
    }
}
impl SessionHost<Socket> for Device {
    type Abort = replica::NoAbort;
    fn lifetimes(&self) -> &driver::connection::Lifetimes<Socket, Self::Abort> {
        &self.session.connections
    }
}
impl Host for Device {
    type Error = String;
    type Socket = Socket;
    type Credentials = ();
    fn invalid(message: &'static str) -> String {
        message.into()
    }
    async fn credentials(&self) -> Result<()> {
        self.live
            .fail_credentials
            .take()
            .map_or(Ok(()), |error| Err(error.into()))
    }
    async fn cursor(&self, _: &()) -> Result<u64> {
        Ok(self.cursor())
    }
    async fn open(&self, _: (), cursor: u64) -> Result<Socket> {
        assert_eq!(cursor, self.cursor());
        self.live.opens.set(self.live.opens.get() + 1);
        if self.live.offline.get() {
            return Err("offline".into());
        }
        let socket = replica::Server::at_cursor(self.remote.cursor.get());
        socket.v3.set(self.live.blocks.borrow().is_some());
        self.live.last_socket.replace(Some(socket.clone()));
        Ok(socket)
    }
    fn abort(&self) {
        self.session.connections.cancel_auto();
    }
    fn mismatch(&self, _: &str) -> String {
        "history".into()
    }
    fn state(&self, name: &str) -> Result<()> {
        self.live.events.borrow_mut().push(name.into());
        self.live.callback(name);
        Ok(())
    }
    fn reconnect_delays(&self) -> (Option<f64>, Option<f64>) {
        (Some(500.), None)
    }
    fn storage(&self, _: Option<&Socket>) -> Result<()> {
        Ok(())
    }
    fn availability(&self, _: bool) -> Result<()> {
        Ok(())
    }
    fn reset_presence(&self) -> Result<()> {
        Ok(())
    }
    fn notify_blocked(&self) -> Result<()> {
        self.live.notify_blocked()
    }
    async fn newly_included(&self) -> Result<bool> {
        self.live.initializing.wait().await;
        self.engine
            .session
            .newly_included(&self, async || {
                self.refresh_selection(&self.vault);
                has_newly_included_files(self.vault.as_ref()).await
            })
            .await
    }
    fn scheduled(&self) -> Result<()> {
        self.engine.session.scheduler.scheduled(self)
    }
    fn ready(&self) -> Result<()> {
        self.live.ready.set(true);
        Ok(())
    }
}
