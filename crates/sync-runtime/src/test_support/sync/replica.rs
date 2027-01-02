//! Run the same pull-only entry point as Wasm using native crypto and in-memory I/O.
mod progress;
use super::*;
use crate::{
    SyncRuntime,
    driver::connection::{Abort, Events, Isolated, IsolatedSessions, Lifetime, Socket},
    transfer::Replica,
};
use std::rc::Rc;
use sync_content::crypto::Cipher;
use sync_native::NativeCrypto;
use sync_vault_store::fixture::apply;
use zeroize::Zeroizing;

type Engine = SyncRuntime<Rc<Server>, Rc<Vault>>;

#[derive(Default)]
pub(crate) struct Server {
    pub(super) v3: Cell<bool>,
    pub(super) on_negotiated: Cell<Option<Box<dyn FnOnce()>>>,
    cursor: Cell<u64>,
    pub(super) opened: RefCell<Vec<u64>>,
    pub(super) watching_storage: Cell<bool>,
    pub(super) closed: Cell<usize>,
    disconnected: Cell<bool>,
    pub(super) authorizing: Gate,
    pub(super) opening: Gate,
}

impl Server {
    pub(super) fn at_cursor(cursor: u64) -> Rc<Self> {
        Rc::new(Self {
            cursor: Cell::new(cursor),
            ..Default::default()
        })
    }
}

impl Socket for Rc<Server> {
    type Error = String;
    type Selection = ();
    fn cursor(&self) -> Result<u64> {
        Ok(self.cursor.get())
    }
    fn close(&self) -> Result<()> {
        self.closed.set(self.closed.get() + 1);
        self.disconnected.set(true);
        Ok(())
    }
    fn protocol_error() -> Self::Error {
        "Unexpected sync protocol".into()
    }
    fn negotiated(&self) -> Result<sync_protocol::realtime::NegotiatedSession> {
        use sync_protocol::realtime::{Capabilities, Deployment, NegotiatedSession, SyncProtocol};
        if let Some(callback) = self.on_negotiated.take() {
            callback();
        }
        if self.disconnected.get() {
            return Err("socket closed".into());
        }
        Ok(NegotiatedSession {
            capabilities: Capabilities {
                block_put_batch: None,
                block_get_batch: None,
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: false,
            },
            protocol: if self.v3.get() {
                SyncProtocol::V3
            } else {
                SyncProtocol::V2
            },
        })
    }
    fn storage(&self, enabled: bool) -> Result<()> {
        self.watching_storage.set(enabled);
        Ok(())
    }
    fn watch(&self, _: Option<&[String]>) -> Result<()> {
        unreachable!()
    }
    fn publish(&self, _: Option<(&str, &())>) -> Result<()> {
        unreachable!()
    }
}

// Native tests let pending host calls finish even after cancellation. This
// exercises the runtime checks independently of browser AbortSignal support.
#[derive(Default)]
pub(crate) struct NoAbort;
impl Abort for NoAbort {
    type Signal = ();
    fn signal(&self) {}
    fn abort(&self) {}
}

pub(super) struct Session {
    lifetime: Rc<Lifetime<Rc<Server>, NoAbort>>,
    engine: Rc<Engine>,
    server: Rc<Server>,
}

impl Session {
    pub(super) fn new(
        engine: &Rc<Engine>,
        server: &Rc<Server>,
        lifetime: Rc<Lifetime<Rc<Server>, NoAbort>>,
    ) -> Self {
        Self {
            lifetime,
            engine: engine.clone(),
            server: server.clone(),
        }
    }
}
impl Isolated for Session {
    type Error = String;
    type Token = ();
    type Socket = Rc<Server>;
    fn sessions(&self) -> &IsolatedSessions<Self::Socket> {
        self.lifetime.sessions()
    }
    fn invalid(message: &'static str) -> String {
        message.into()
    }
    fn mismatch(&self, message: &str) -> String {
        message.into()
    }
    async fn token(&self) -> Result<()> {
        self.server.authorizing.wait().await;
        Ok(())
    }
    async fn open(&self, _: (), cursor: u64, _: Rc<Events<Self::Socket>>) -> Result<Self::Socket> {
        self.server.opened.borrow_mut().push(cursor);
        self.server.opening.wait().await;
        self.server.disconnected.set(false);
        Ok(self.server.clone())
    }
}

impl Replica<Rc<Vault>> for Session {
    type Workspace = Vault;
    async fn with_workspace(
        &self,
        attachment: &crate::session::Attachment<Rc<Vault>>,
        version: crate::session::FileVersion,
        socket: Rc<Server>,
        work: impl AsyncFnOnce(&Vault, Options, Check<'_, String>) -> Result<()>,
    ) -> Result<()> {
        assert!(Rc::ptr_eq(&socket, &self.server));
        work(
            &attachment.store,
            Options {
                atomic_writes: false,
                ..options()
            },
            &|_| {
                attachment
                    .watch
                    .check(|| crate::driver::SESSION_STORE_CHANGED.to_string())?;
                version.check(
                    &self.engine.session,
                    || crate::driver::SESSION_STORE_CHANGED.to_string(),
                    || "rules changed".to_string(),
                )
            },
        )
        .await
    }
}

struct Device {
    engine: Rc<Engine>,
    server: Rc<Server>,
    vault: Rc<Vault>,
}

impl Device {
    fn new(vault: Vault, cursor: u64) -> Self {
        let engine = Rc::new(Engine::default());
        let vault = Rc::new(vault);
        engine.set_store(vault.clone(), Default::default());
        let server = Server::at_cursor(cursor);
        Self {
            engine,
            server,
            vault,
        }
    }
    fn pull(&self) -> Result<impl Future<Output = Result<()>> + use<>> {
        self.engine
            .pull_only(Session::new(&self.engine, &self.server, Rc::default()))
    }
    fn run(&self) -> Result<()> {
        self.pull()?
            .now_or_never()
            .expect("unexpected suspended pull")
    }
}

fn encrypted(path: &str, change: impl FnOnce(&mut State, &mut Vec<u8>)) -> Device {
    let key = || Zeroizing::new(vec![7; 32]);
    let writer = Cipher::new(NativeCrypto, key());
    let mut entry = state("note", 5);
    let body = "내 노트".as_bytes().to_vec();
    let metadata = Metadata {
        path: path.into(),
        hash: Some(disk::hash(&body)),
    };
    entry.encrypted_metadata = writer
        .encrypt_metadata(&metadata, &entry.context())
        .now_or_never()
        .unwrap()
        .unwrap();
    let mut blob = writer
        .encrypt_blob(&body, "note")
        .now_or_never()
        .unwrap()
        .unwrap();
    change(&mut entry, &mut blob);
    let mut vault = Vault::write_files(vec![page(5, false, vec![entry])], &[]);
    vault.encrypted = Some(payload::Payloads::new(vault.disk.host(
        encrypted::Downloads {
            cipher: Cipher::new(Default::default(), key()),
            blobs: Rc::new(RefCell::new(HashMap::from([("note".into(), blob)]))),
        },
    )));
    vault.cursor.set(4);
    Device::new(vault, 5)
}

#[test]
fn native_pull_installs_authenticated_bytes_and_checkpoints_after_the_write() {
    let d = encrypted("notes/a.md", |_, _| {});
    d.vault.gates.write.close();
    let mut work = Box::pin(d.pull().unwrap());
    assert!(work.as_mut().now_or_never().is_none());
    assert_eq!(d.vault.cursor.get(), 4);
    assert!(d.vault.disk.writer.files.borrow().is_empty());
    assert!(d.pull().is_err());
    assert!(
        d.engine
            .session
            .scheduler
            .schedule
            .borrow_mut()
            .start()
            .is_err()
    );
    d.vault.gates.write.open();
    assert_eq!(work.now_or_never(), Some(Ok(())));
    assert_eq!(*d.server.opened.borrow(), [4]);
    assert_eq!(d.server.closed.get(), 1);
    assert_eq!(d.vault.disk.text("notes/a.md").as_deref(), Some("내 노트"));
    let row = d.vault.disk.state("note");
    assert_eq!(row["remote"]["revision"], 1);
    assert!(row["dirty"].is_null());
    assert_eq!(*d.vault.trace.checkpoints.borrow(), [5]);
    assert_eq!(d.vault.trace.recoveries.get(), 0);
    let host = &d.vault.encrypted.as_ref().unwrap().host;
    assert_eq!(
        host.cached.borrow()["note"].1,
        host.context.blobs.borrow()["note"]
    );
    d.vault.drained();
    assert!(!d.engine.session.scheduler.sync_busy());
    assert_eq!(
        d.engine.session.scheduler.schedule.borrow_mut().start(),
        Ok(true)
    );
    assert!(d.pull().is_err());
}

#[test]
fn authentication_failure_closes_the_socket_without_installing_or_checkpointing() {
    for metadata in [true, false] {
        let d = encrypted("notes/a.md", |entry, blob| {
            if metadata {
                entry.revision += 1;
            } else {
                *blob.last_mut().unwrap() ^= 1;
            }
        });
        let error = d.run().unwrap_err();
        assert!(
            error.contains(if metadata {
                "metadata authentication"
            } else {
                "Decryption failed"
            }),
            "{error}"
        );
        assert_eq!(d.server.closed.get(), 1);
        assert!(d.vault.disk.writer.files.borrow().is_empty());
        assert!(d.vault.disk.state("note").is_null());
        assert_eq!(d.vault.cursor.get(), 4);
        assert!(!d.engine.session.scheduler.sync_busy());
        d.vault.drained();
    }
}

#[test]
fn authenticated_blob_with_the_wrong_hash_never_reaches_disk_or_cache() {
    for path in ["notes/a.md", "notes/image.png"] {
        let d = encrypted(path, |_, blob| {
            let writer = Cipher::new(NativeCrypto, Zeroizing::new(vec![7; 32]));
            *blob = writer
                .encrypt_blob(&b"other".to_vec(), "note")
                .now_or_never()
                .unwrap()
                .unwrap();
        });
        assert!(
            d.run()
                .unwrap_err()
                .contains("Entry state note@1 hash does not match metadata.")
        );
        assert!(d.vault.disk.writer.files.borrow().is_empty());
        assert!(d.vault.disk.state("note").is_null());
        assert!(
            d.vault
                .encrypted
                .as_ref()
                .unwrap()
                .host
                .cached
                .borrow()
                .is_empty()
        );
        assert_eq!(d.vault.cursor.get(), 4);
        assert_eq!(d.server.closed.get(), 1);
    }
}

#[test]
fn a_failed_write_can_replay_the_same_page_from_the_previous_cursor() {
    let d = encrypted("notes/a.md", |_, _| {});
    let entries = d.vault.source.script().borrow()[0]
        .as_ref()
        .unwrap()
        .entries
        .clone();
    d.vault
        .source
        .script()
        .borrow_mut()
        .push_back(Ok(page(5, false, entries)));
    d.vault.disk.fail.write.set(Some("notes/a.md"));
    assert!(d.run().unwrap_err().contains("write failed"));
    assert_eq!(d.vault.cursor.get(), 4);
    assert!(d.vault.disk.state("note").is_null());
    assert!(d.vault.disk.gate.is_empty());
    d.run().unwrap();
    assert_eq!(*d.server.opened.borrow(), [4, 4]);
    assert_eq!(d.server.closed.get(), 2);
    assert_eq!(d.vault.disk.text("notes/a.md").as_deref(), Some("내 노트"));
    assert_eq!(d.vault.cursor.get(), 5);
}

#[test]
fn pending_and_blocked_edits_reject_before_opening_a_socket() {
    for reason in [None, Some("incompatible_path")] {
        let d = Device::new(Vault::record_plans(vec![]), 0);
        d.vault.disk.edit("a", "a.md", "local", 0);
        if let Some(reason) = reason {
            let mut dirty = d.vault.disk.state("a")["dirty"].clone();
            dirty["status"] = json!("blocked");
            dirty["blockedReason"] = json!(reason);
            apply(
                &d.vault.disk.tables,
                json!({"markDirty":{"mutation":dirty}}),
            )
            .unwrap();
        }
        let before = d.vault.disk.state("a");
        assert!(d.run().unwrap_err().contains("no pending local changes"));
        assert!(d.server.opened.borrow().is_empty());
        assert_eq!(d.vault.disk.state("a"), before);
        assert!(!d.engine.session.scheduler.sync_busy());
    }
}

#[test]
fn reservation_survives_stop_and_releases_on_drop_or_disposal() {
    let d = encrypted("notes/a.md", |_, _| {});
    let socket = d.engine.session.scheduler.sockets.reserve();
    assert!(d.pull().is_err());
    drop(socket);
    let work = d.pull().unwrap();
    d.engine.session.scheduler.schedule.borrow_mut().stop();
    assert!(
        d.engine
            .session
            .scheduler
            .schedule
            .borrow()
            .shared_session()
            .is_err()
    );
    assert!(d.pull().is_err());
    drop(work);
    let work = d.pull().unwrap();
    d.engine.session.scheduler.schedule.borrow_mut().dispose();
    assert!(
        work.now_or_never()
            .unwrap()
            .unwrap_err()
            .contains("disposed")
    );
    assert!(d.pull().is_err());
    assert!(d.server.opened.borrow().is_empty());
}

#[test]
fn dropping_a_suspended_write_closes_the_socket_and_releases_reservations() {
    use sync_trace::evidence::{
        Detail,
        pull::{Action, Effect, Version},
    };
    let d = encrypted("notes/a.md", |_, _| {});
    d.engine.set_recording(true);
    d.vault.gates.write.close();
    let mut work = Box::pin(d.pull().unwrap());
    assert!(work.as_mut().now_or_never().is_none());
    drop(work);
    let capture = d.engine.snapshot_trace().unwrap();
    let effects: Vec<_> = crate::analysis::evidence(&capture)
        .filter_map(|(seq, e)| {
            if let Detail::Effect(effect) = e.detail {
                Some((seq, e.cause, effect))
            } else {
                None
            }
        })
        .collect();
    let begin = effects
        .iter()
        .find(|(_, _, event)| {
            matches!(
                event,
                Effect::Begin {
                    version: Version::Whole,
                    action: Action::Replica
                }
            )
        })
        .unwrap()
        .0;
    assert!(
        effects
            .iter()
            .any(|(_, cause, event)| *cause == Some(begin) && *event == Effect::Cancelled)
    );
    assert!(
        !effects
            .iter()
            .any(|(_, _, event)| matches!(event, Effect::End { .. }))
    );
    assert_eq!(d.server.closed.get(), 1);
    assert_eq!(d.vault.cursor.get(), 4);
    assert!(d.vault.disk.writer.files.borrow().is_empty());
    assert!(!d.engine.session.scheduler.sync_busy());
    d.vault.drained();
    assert!(d.pull().is_ok());
}

#[test]
fn reattaching_the_same_store_during_authorization_invalidates_the_session() {
    let d = encrypted("notes/a.md", |_, _| {});
    d.server.authorizing.close();
    let mut work = Box::pin(d.pull().unwrap());
    assert!(work.as_mut().now_or_never().is_none());
    let store = d.engine.detach_store().unwrap();
    d.engine.set_store(store, Default::default());
    d.server.authorizing.open();
    assert_eq!(
        work.now_or_never(),
        Some(Err("Sync store changed during session.".into()))
    );
    assert!(d.server.opened.borrow().is_empty());
    d.run().unwrap();
}

#[test]
fn rules_changed_during_read_only_authorization_require_a_new_pull() {
    let d = encrypted("notes/a.md", |_, _| {});
    d.server.authorizing.close();
    let mut work = Box::pin(d.pull().unwrap());
    assert!(work.as_mut().now_or_never().is_none());
    d.engine.invalidate_file_rules();
    d.server.authorizing.open();
    assert_eq!(work.now_or_never(), Some(Err("rules changed".into())));
    assert_eq!(d.vault.cursor.get(), 4);
    assert!(d.vault.disk.writer.files.borrow().is_empty());
    assert_eq!(d.server.closed.get(), 1);
    d.run().unwrap();
}

#[test]
fn a_cursor_ahead_of_the_server_requires_rebuilding_the_replica() {
    let d = encrypted("notes/a.md", |_, _| {});
    d.server.cursor.set(3);
    assert!(
        d.run()
            .unwrap_err()
            .contains("Connect a fresh replica directory")
    );
    assert_eq!(d.server.closed.get(), 1);
    assert!(d.vault.trace.requests.borrow().is_empty());
    assert_eq!(d.vault.cursor.get(), 4);
}
