use super::*;
use futures_util::FutureExt;
use std::{cell::Cell, pin::pin, rc::Weak};

#[derive(Default)]
struct Trace {
    events: RefCell<Vec<&'static str>>,
    renewal: Cell<Option<u32>>,
    immediate: Cell<bool>,
    close_on_send: Cell<bool>,
    expire_on_arm: Cell<bool>,
    fail_cancel: Cell<bool>,
    confirming: Cell<bool>,
    confirmation: RefCell<Option<Result<DeploymentState, String>>>,
}
impl Trace {
    fn record(&self, event: &'static str) {
        self.events.borrow_mut().push(event);
    }
}

struct Socket {
    channel: Weak<Channel<Socket>>,
    trace: Rc<Trace>,
}

fn setup() -> (Rc<Channel<Socket>>, Rc<Trace>) {
    setup_with_policy(None, DeploymentState::Unknown)
}

fn setup_with_policy(
    policy: Option<crate::realtime::Rollout>,
    state: DeploymentState,
) -> (Rc<Channel<Socket>>, Rc<Trace>) {
    let trace = Rc::new(Trace::default());
    let channel = Rc::new_cyclic(|weak| {
        let ch = Channel::new(
            Socket {
                channel: weak.clone(),
                trace: trace.clone(),
            },
            (),
            Deployment::SelfHosted,
        )
        .with_deployment_state(state);
        match policy {
            Some(rollout) => ch.with_rollout(rollout),
            None => ch,
        }
    });
    (channel, trace)
}

impl Host for Socket {
    type Error = String;
    type Errors = ();
    type Body = Value;
    type Cancel = Rc<Trace>;

    fn connection(_: &(), message: &str) -> String {
        message.into()
    }
    fn fault(_: &(), fault: Fault) -> String {
        format!("{fault:?}")
    }
    async fn confirm_deployment(
        &self,
        observed: DeploymentState,
    ) -> Result<DeploymentState, String> {
        std::future::poll_fn(|_| {
            if self.trace.confirming.get() {
                return std::task::Poll::Pending;
            }
            std::task::Poll::Ready(self.trace.confirmation.take().unwrap_or(Ok(observed)))
        })
        .await
    }
    fn start(&self) -> Result<(), String> {
        self.trace.record("start");
        Ok(())
    }
    fn schedule_renewal(&self, delay_ms: u32) -> Result<(), String> {
        self.trace.renewal.set(Some(delay_ms));
        Ok(())
    }
    fn detach(&self) {
        self.trace.record("detach");
    }
    fn disconnect(&self) {
        self.trace.record("disconnect");
    }
    fn deadline(&self, ticket: &Ticket, _: bool) -> Result<Option<Rc<Trace>>, String> {
        self.trace.record("arm");
        if self.trace.expire_on_arm.get() {
            self.channel
                .upgrade()
                .unwrap()
                .timeout(&ticket.id, ticket.serial)?;
        }
        Ok(Some(self.trace.clone()))
    }
    fn cancel(trace: Rc<Trace>) -> Result<(), String> {
        trace.record("cancel");
        if trace.fail_cancel.take() {
            return Err("cancel failed".into());
        }
        Ok(())
    }
    fn encode_v3(
        batch: &[crate::realtime::V3Mutation<'_>],
    ) -> std::result::Result<Self::Body, Self::Error> {
        Ok(serde_json::to_value(batch).unwrap())
    }
    fn send(&self, request: Request, id: &str, _: &Value) -> Result<(), String> {
        self.trace.record("send");
        if self.trace.close_on_send.get() {
            return self.channel.upgrade().unwrap().disconnected(1000, "");
        }
        if self.trace.immediate.get() {
            let frames = super::super::tests::frames();
            let body = &frames["helloAck"];
            self.channel.upgrade().unwrap().receive(
                request.contract().expect,
                Some(id),
                body,
                || body.clone(),
            )?;
        }
        Ok(())
    }
    fn output(_: Request, body: &Value) -> Result<Value, String> {
        Ok(body.clone())
    }
    fn subscribe(&self, _: &Value) -> Result<(), String> {
        unreachable!()
    }
    fn notify(&self, event: Notification) -> Result<(), String> {
        assert!(matches!(event, Notification::Policy(..)));
        self.trace.record("policy");
        Ok(())
    }
    fn error(&self, _: &String) -> Result<(), String> {
        self.trace.record("error");
        Ok(())
    }
    fn closed(&self, _: u16, _: &str, _: Option<&String>) -> Result<(), String> {
        self.trace.record("closed");
        Ok(())
    }
}

#[test]
fn v2_writes_require_a_negotiated_socket_before_allocating_a_ticket() {
    use crate::realtime::V2Request::*;
    let (channel, trace) = setup();
    for kind in [CommitMany, Restore, RestoreMany] {
        assert_eq!(
            channel
                .request(Request::V2(kind), Value::Null)
                .now_or_never(),
            Some(Err("sync websocket has no negotiated session".into()))
        );
    }
    assert!(trace.events.borrow().is_empty());
    trace.immediate.set(true);
    assert_eq!(
        channel.open(async { Ok(None) }, Value::Null).now_or_never(),
        Some(Ok(()))
    );
    for kind in [CommitMany, Restore, RestoreMany] {
        assert!(matches!(
            channel
                .request(Request::V2(kind), Value::Null)
                .now_or_never(),
            Some(Ok(_))
        ));
    }
    channel.close().unwrap();
    assert!(channel.negotiated().is_err());
    assert_eq!(
        trace
            .events
            .borrow()
            .iter()
            .filter(|&&e| e == "send")
            .count(),
        4
    );
}

#[test]
fn synchronous_hello_sets_session_state_before_start() {
    let (channel, trace) = setup();
    trace.immediate.set(true);
    assert_eq!(
        channel.open(async { Ok(None) }, Value::Null).now_or_never(),
        Some(Ok(()))
    );
    assert_eq!(channel.deployment_state(), DeploymentState::Unknown);
    assert_eq!(trace.renewal.get(), None);
    assert_eq!(channel.cursor(), 6);
    assert_eq!(channel.storage().storage_used_bytes, 24_300_000);
    assert_eq!(*trace.events.borrow(), ["arm", "send", "cancel", "start"]);
}

#[test]
fn renewal_timeout_and_late_ack_leave_unrelated_requests_alive() {
    let (channel, trace) = setup();
    let mut pending = pin!(channel.request(Request::States, Value::Null));
    assert!(pending.as_mut().now_or_never().is_none());
    channel.renew(Some(Value::String("fresh".into()))).unwrap();
    channel.timeout("sync-request-2", 2).unwrap();
    assert_eq!(trace.renewal.take(), Some(5_000));
    channel
        .receive(
            "reauthenticated",
            Some("sync-request-2"),
            &Value::Null,
            || unreachable!(),
        )
        .unwrap();
    assert_eq!(trace.renewal.take(), None);
    channel.renew(Some(Value::String("fresh".into()))).unwrap();
    channel
        .receive(
            "reauthentication_failed",
            Some("sync-request-3"),
            &Value::Null,
            || unreachable!(),
        )
        .unwrap();
    assert_eq!(trace.renewal.take(), Some(5_000));
    channel
        .receive(
            "entry_states_listed",
            Some("sync-request-1"),
            &Value::Null,
            || unreachable!(),
        )
        .unwrap();
    assert_eq!(pending.now_or_never(), Some(Ok(Value::Null)));
    assert!(!trace.events.borrow().contains(&"error"));
}

#[test]
fn close_settles_every_request_even_when_one_timer_fails() {
    let (channel, trace) = setup();
    let mut a = pin!(channel.request(Request::States, Value::Null));
    let mut b = pin!(channel.request(Request::States, Value::Null));
    assert!(a.as_mut().now_or_never().is_none());
    assert!(b.as_mut().now_or_never().is_none());
    trace.fail_cancel.set(true);
    assert_eq!(channel.close(), Err("cancel failed".into()));
    channel.close().unwrap();
    assert_eq!(a.now_or_never(), Some(Err(channel.closed_error())));
    assert_eq!(b.now_or_never(), Some(Err(channel.closed_error())));
    assert_eq!(
        *trace.events.borrow(),
        [
            "arm",
            "send",
            "arm",
            "send",
            "detach",
            "cancel",
            "cancel",
            "disconnect"
        ]
    );
}

#[test]
fn synchronous_close_during_send_settles_the_request_and_cancels_its_deadline() {
    let (channel, trace) = setup();
    trace.close_on_send.set(true);
    assert_eq!(
        channel.request(Request::States, Value::Null).now_or_never(),
        Some(Err(channel.closed_error()))
    );
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "send", "detach", "cancel", "closed"]
    );
}

#[test]
fn synchronous_timeout_cancels_late_timer_without_sending() {
    let (channel, trace) = setup();
    trace.expire_on_arm.set(true);
    assert_eq!(
        channel.request(Request::States, Value::Null).now_or_never(),
        Some(Err("sync websocket request timed out".into()))
    );
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "detach", "closed", "disconnect", "cancel"]
    );
}

#[test]
fn only_current_heartbeat_timeout_reports_and_disconnects() {
    let (channel, trace) = setup();
    channel.heartbeat(&Value::Null).unwrap();
    channel.heartbeat(&Value::Null).unwrap();
    channel
        .receive(
            "heartbeat_ack",
            Some("heartbeat"),
            &Value::Null,
            || unreachable!(),
        )
        .unwrap();
    channel.heartbeat(&Value::Null).unwrap();
    channel.timeout("heartbeat", 1).unwrap();
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "send", "cancel", "arm", "send"]
    );
    trace.events.borrow_mut().clear();
    channel.timeout("heartbeat", 2).unwrap();
    channel.timeout("heartbeat", 2).unwrap();
    assert_eq!(
        *trace.events.borrow(),
        ["detach", "cancel", "error", "closed", "disconnect"]
    );
}

#[test]
fn missing_hello_policy_disconnects_before_starting_heartbeat() {
    let (channel, trace) = setup();
    let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
    assert!(opening.as_mut().now_or_never().is_none());
    let mut ack = super::super::tests::frames()["helloAck"].take();
    ack["apiVersion"] = serde_json::json!("2026.03.12");
    ack.as_object_mut().unwrap().remove("policy");
    channel
        .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
        .unwrap();
    assert_eq!(channel.capabilities(), None);
    assert!(
        opening
            .now_or_never()
            .unwrap()
            .unwrap_err()
            .contains("policy")
    );
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "send", "cancel", "detach", "disconnect"]
    );
}

#[test]
fn mismatched_heartbeat_rejects_pending_requests_and_cancels_both_deadlines() {
    let (channel, trace) = setup();
    let mut pending = pin!(channel.request(Request::States, Value::Null));
    assert!(pending.as_mut().now_or_never().is_none());
    channel.heartbeat(&Value::Null).unwrap();
    trace.events.borrow_mut().clear();
    channel
        .receive(
            "entry_states_listed",
            Some("heartbeat"),
            &Value::Null,
            || unreachable!(),
        )
        .unwrap();
    assert!(pending.now_or_never().unwrap().is_err());
    channel.close().unwrap();
    assert_eq!(
        *trace.events.borrow(),
        [
            "cancel",
            "detach",
            "cancel",
            "error",
            "closed",
            "disconnect"
        ]
    );
}

#[test]
fn disconnect_after_hello_before_open_resumes_never_starts_heartbeat() {
    let (channel, trace) = setup();
    let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
    assert!(opening.as_mut().now_or_never().is_none());
    let ack = super::super::tests::frames()["helloAck"].take();
    channel
        .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
        .unwrap();
    assert!(channel.capabilities().is_some());
    channel.disconnected(1000, "").unwrap();
    assert_eq!(channel.capabilities(), None);
    assert!(!channel.supports_presence());
    assert!(opening.now_or_never().unwrap().is_err());
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "send", "cancel", "detach", "closed"]
    );
}

#[test]
fn terminal_closes_reject_open_and_pending_requests_with_the_same_fault() {
    let repair = "sync paused for vault repair";
    for (code, reason, error_code, message) in [
        (1013, repair, "sync_paused", crate::realtime::REPAIR_MESSAGE),
        (4403, repair, "sync_paused", crate::realtime::REPAIR_MESSAGE),
        (
            4406,
            "",
            "update_required",
            "Update the Synch client before syncing",
        ),
    ] {
        let fault = Socket::fault(
            &(),
            Fault::Server {
                code: error_code.into(),
                message: message.into(),
            },
        );
        let (channel, trace) = setup();
        let opening = channel.open(async { Ok(Some((code, reason.into()))) }, Value::Null);
        assert_eq!(opening.now_or_never(), Some(Err(fault.clone())));
        assert_eq!(*trace.events.borrow(), ["detach", "disconnect"]);

        let (channel, trace) = setup();
        trace.immediate.set(true);
        assert_eq!(
            channel.open(async { Ok(None) }, Value::Null).now_or_never(),
            Some(Ok(()))
        );
        trace.immediate.set(false);
        let mut pending = pin!(channel.request(Request::States, Value::Null));
        assert!(pending.as_mut().now_or_never().is_none());
        trace.events.borrow_mut().clear();
        channel.disconnected(code, reason).unwrap();
        assert_eq!(pending.now_or_never(), Some(Err(fault.clone())));
        assert_eq!(channel.negotiated(), Err(fault.clone()));
        for method in [
            Request::States,
            Request::Versions,
            Request::V2(crate::realtime::V2Request::CommitMany),
        ] {
            assert_eq!(
                channel.request(method, Value::Null).now_or_never(),
                Some(Err(fault.clone()))
            );
        }
        assert_eq!(
            *trace.events.borrow(),
            ["detach", "cancel", "error", "closed"]
        );
    }
}

#[test]
fn policy_received_before_open_resumes_survives_session_start() {
    let (channel, trace) = setup();
    let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
    assert!(opening.as_mut().now_or_never().is_none());
    let ack = super::super::tests::frames()["helloAck"].take();
    channel
        .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
        .unwrap();
    let update = serde_json::json!({
        "policy": {"storageLimitBytes":60,"maxFileSizeBytes":20},
        "storageStatus":{"storageUsedBytes":10,"storageLimitBytes":50}
    });
    channel
        .receive("policy_updated", None, &update, || update.clone())
        .unwrap();
    assert_eq!(opening.now_or_never(), Some(Ok(())));
    assert_eq!(channel.file_limit(), 20);
    assert_eq!(
        channel.capabilities().unwrap().deployment,
        Deployment::SelfHosted
    );
    assert_eq!(channel.storage().storage_used_bytes, 10);
    assert_eq!(channel.storage().storage_limit_bytes, 60);
    assert_eq!(
        *trace.events.borrow(),
        ["arm", "send", "cancel", "policy", "start"]
    );
}

#[test]
fn request_timeout_rejects_all_waiters_and_ignores_late_deadlines() {
    let (channel, trace) = setup();
    let mut a = pin!(channel.request(Request::States, Value::Null));
    let mut b = pin!(channel.request(Request::States, Value::Null));
    assert!(a.as_mut().now_or_never().is_none());
    assert!(b.as_mut().now_or_never().is_none());
    trace.events.borrow_mut().clear();
    channel.timeout("sync-request-1", 1).unwrap();
    channel.timeout("sync-request-2", 2).unwrap();
    for result in [a.now_or_never(), b.now_or_never()] {
        assert_eq!(result, Some(Err("sync websocket request timed out".into())));
    }
    assert_eq!(
        *trace.events.borrow(),
        ["detach", "cancel", "cancel", "closed", "disconnect"]
    );
}

#[test]
fn paired_access_closes_preserve_the_original_error_for_waiting_transfers() {
    for (code, reason, server_code) in [
        (4401, "missing socket session", "unauthorized"),
        (4403, "vault access denied", "unauthorized"),
        (
            1013,
            "vault access temporarily unavailable",
            "access_unavailable",
        ),
        (1013, "shared sync paused", "sharing_suspended"),
        (4409, "replaced", "local_vault_replaced"),
    ] {
        let (channel, trace) = setup();
        trace.immediate.set(true);
        channel
            .open(async { Ok(None) }, Value::Null)
            .now_or_never()
            .unwrap()
            .unwrap();
        trace.events.borrow_mut().clear();
        let body = serde_json::json!({"code":server_code,"message":"server detail"});
        channel
            .receive("session_error", None, &body, || body.clone())
            .unwrap();
        channel.disconnected(code, reason).unwrap();
        assert_eq!(
            channel.negotiated(),
            Err(Socket::fault(
                &(),
                Fault::Server {
                    code: server_code.into(),
                    message: "server detail".into(),
                }
            ))
        );
        assert_eq!(*trace.events.borrow(), ["error", "detach", "closed"]);
    }
}

#[test]
fn an_unrelated_session_error_does_not_replace_the_actual_close() {
    let (channel, _) = setup();
    let body = serde_json::json!({"code":"detach_failed","message":"retry"});
    channel
        .receive("session_error", None, &body, || body.clone())
        .unwrap();
    channel.disconnected(4403, "vault access denied").unwrap();
    assert_eq!(channel.negotiated(), Err(channel.closed_error()));
}

#[test]
fn a_manual_close_does_not_reuse_a_previous_session_error() {
    let (channel, _) = setup();
    let body = serde_json::json!({"code":"detach_failed","message":"retry"});
    channel
        .receive("session_error", None, &body, || body.clone())
        .unwrap();
    channel.close().unwrap();
    assert_eq!(channel.negotiated(), Err(channel.closed_error()));
}

#[test]
fn a_different_close_reason_still_reports_its_own_error() {
    let (channel, trace) = setup();
    let body = serde_json::json!({"code":"local_vault_replaced","message":"replaced"});
    channel
        .receive("session_error", None, &body, || body.clone())
        .unwrap();
    channel.disconnected(1013, "shared sync paused").unwrap();
    assert_eq!(
        channel.negotiated(),
        Err(Socket::fault(
            &(),
            close_error(1013, "shared sync paused").unwrap()
        ))
    );
    assert_eq!(
        *trace.events.borrow(),
        ["error", "detach", "error", "closed"]
    );
}

#[cfg(not(target_arch = "wasm32"))]
#[test]
fn only_typed_v3_commits_can_write_on_v3_and_never_on_v2() {
    use crate::realtime::{Rollout, V2Request, V3Mutation, V3Proof};
    use sync_content::{
        ContentRef, Operation,
        crypto::Cipher,
        v3::{EncryptedRevision, KeyVersion, Metadata, Revision},
    };
    use sync_platform::native_crypto::NativeCrypto;
    use zeroize::Zeroizing;
    let id = |n: u8| format!("00000000-0000-4000-8000-{n:012}").parse().unwrap();
    let revision = Revision {
        entry_id: id(1),
        revision: 8,
        op: Operation::Upsert,
        content_ref: Some(ContentRef::Block(id(2))),
    };
    let keys = Cipher::new(NativeCrypto, Zeroizing::new(vec![7; 32]));
    let version = KeyVersion::new(1).unwrap();
    let cipher = keys.v3(id(7), version);
    let seal = |r: Revision| {
        let fields = Metadata {
            path: "note.md".into(),
            content_key_version: r.content_ref.map(|_| version),
            length: r.content_ref.map(|_| 1),
            sha256: r.content_ref.map(|_| [1; 32]),
        };
        cipher.seal_for_commit(r, &fields).now_or_never().unwrap()
    };
    let block = seal(revision).unwrap();
    let staged = V3Mutation::new(id(3), &block, V3Proof::Transfer(id(4))).unwrap();
    let wire = serde_json::to_value(staged).unwrap();
    assert_eq!(
        wire,
        serde_json::json!({
            "mutationId":id(3),"entryId":id(1),"op":"upsert","baseRevision":7,
            "contentRef":{"rootKind":"block","rootId":id(2)},"transferId":id(4),"encryptedMetadata":block.wire()
        })
    );
    let deleted = Revision {
        op: Operation::Delete,
        content_ref: None,
        ..revision
    };
    let tombstone = seal(deleted).unwrap();
    let restored = V3Mutation::new(id(5), &tombstone, V3Proof::Restore(id(6))).unwrap();
    let wire = serde_json::to_value(restored).unwrap();
    assert_eq!(wire.get("contentRef"), Some(&Value::Null));
    assert_eq!(wire["versionId"], id(6).to_string());
    assert!(wire.get("transferId").is_none());
    let envelope = EncryptedRevision::parse(wire["encryptedMetadata"].as_str().unwrap()).unwrap();
    assert!(
        cipher
            .open_revision(deleted, &envelope)
            .now_or_never()
            .unwrap()
            .is_ok()
    );
    assert!(
        cipher
            .open_revision(revision, &envelope)
            .now_or_never()
            .unwrap()
            .is_err()
    );
    let legacy = seal(Revision {
        content_ref: Some(ContentRef::WholeV2(id(2))),
        ..revision
    })
    .unwrap();
    for invalid in [&tombstone, &legacy] {
        assert!(V3Mutation::new(id(3), invalid, V3Proof::Transfer(id(4))).is_err());
    }
    assert!(
        seal(Revision {
            revision: 0,
            ..revision
        })
        .is_err()
    );

    let (v2, trace) = setup();
    trace.immediate.set(true);
    v2.open(async { Ok(None) }, Value::Null)
        .now_or_never()
        .unwrap()
        .unwrap();
    assert!(v2.commit_v3(&[staged]).now_or_never().unwrap().is_err());

    let (channel, trace) = setup_with_policy(
        Some(Rollout {
            first_v3: "2027.01.01",
            self_hosted_grace: None,
        }),
        DeploymentState::Unknown,
    );
    let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
    assert!(opening.as_mut().now_or_never().is_none());
    let mut ack = super::super::tests::frames()["helloAck"].take();
    ack["apiVersion"] = serde_json::json!("2027.01.01");
    channel
        .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
        .unwrap();
    opening.now_or_never().unwrap().unwrap();
    trace.events.borrow_mut().clear();
    trace.immediate.set(true);
    for request in [
        Request::V2(V2Request::CommitMany),
        Request::V2(V2Request::Restore),
        Request::V2(V2Request::RestoreMany),
        Request::V3Commit,
    ] {
        assert!(
            channel
                .request(request, Value::Null)
                .now_or_never()
                .unwrap()
                .is_err()
        );
    }
    assert!(channel.commit_v3(&[]).now_or_never().unwrap().is_err());
    assert!(
        channel
            .commit_v3(&[staged; 101])
            .now_or_never()
            .unwrap()
            .is_err()
    );
    assert!(trace.events.borrow().is_empty());
    channel
        .commit_v3(&[staged, restored])
        .now_or_never()
        .unwrap()
        .unwrap();
    assert_eq!(*trace.events.borrow(), ["arm", "send", "cancel"]);
}

#[test]
fn confirmed_cutover_survives_reconnects_and_rejects_downgrades_during_grace() {
    use DeploymentState::*;
    use serde_json::json;
    let grace = crate::realtime::Rollout {
        first_v3: "2027.01.01",
        self_hosted_grace: Some(crate::realtime::UpgradeGrace::new("2026.12.15", 2027, 1, 1)),
    };
    let connect = |saved: DeploymentState, version: Value, invalid: Option<&str>| {
        let stored = serde_json::to_string(&saved).unwrap();
        let (channel, trace) =
            setup_with_policy(Some(grace), serde_json::from_str(&stored).unwrap());
        let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
        assert!(opening.as_mut().now_or_never().is_none());
        let mut ack = super::super::tests::frames()["helloAck"].take();
        ack["apiVersion"] = version;
        if let Some(field) = invalid {
            ack[field] = Value::Null;
        }
        channel
            .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
            .unwrap();
        let result = opening.now_or_never().unwrap();
        if result.is_err() {
            assert!(!trace.events.borrow().contains(&"start"));
            assert_eq!(channel.cursor(), 0);
            assert_eq!(channel.policy(), Policy::default());
            assert_eq!(channel.deployment_state(), saved);
        }
        channel.close().unwrap();
        (channel.deployment_state(), result)
    };

    let old = json!("2026.12.15");
    let new = json!("2027.01.01");
    let (before, result) = connect(Unknown, old.clone(), None);
    result.unwrap();
    assert_eq!(before, V2);
    for field in ["cursor", "policy", "storageStatus"] {
        assert!(connect(before, new.clone(), Some(field)).1.is_err());
    }
    let (after, result) = connect(before, new.clone(), None);
    result.unwrap();
    assert_eq!(after, V3);
    for downgrade in [old, Value::Null, json!("bad version")] {
        let (_, result) = connect(after, downgrade, None);
        assert!(result.unwrap_err().contains("server_update_required"));
    }
    assert_eq!(connect(after, new, None), (V3, Ok(())));
}

#[test]
fn a_build_without_rollout_cannot_reopen_a_recorded_v3_deployment() {
    let (channel, trace) = setup_with_policy(None, DeploymentState::V3);
    trace.immediate.set(true);
    let result = channel
        .open(async { Ok(None) }, Value::Null)
        .now_or_never()
        .unwrap();
    assert!(result.is_err());
    assert_eq!(channel.deployment_state(), DeploymentState::V3);
    assert!(!trace.events.borrow().contains(&"start"));
}

#[test]
fn storage_must_confirm_the_protocol_before_any_sync_work_starts() {
    use DeploymentState::*;
    let grace = crate::realtime::Rollout {
        first_v3: "2027.01.01",
        self_hosted_grace: Some(crate::realtime::UpgradeGrace::new("2026.12.15", 2027, 1, 1)),
    };
    for (version, stored, expected) in [
        ("2026.12.15", Ok(V3), "server_update_required"),
        ("2027.01.01", Err("disk full".to_owned()), "disk full"),
        ("2027.01.01", Ok(V2), "Failed to persist"),
    ] {
        let (channel, trace) = setup_with_policy(Some(grace), Unknown);
        trace.confirming.set(true);
        let mut opening = pin!(channel.open(async { Ok(None) }, Value::Null));
        assert!(opening.as_mut().now_or_never().is_none());
        let mut ack = super::super::tests::frames()["helloAck"].take();
        ack["apiVersion"] = version.into();
        channel
            .receive("hello_ack", ack["requestId"].as_str(), &ack, || ack.clone())
            .unwrap();
        assert!(opening.as_mut().now_or_never().is_none());
        assert!(channel.negotiated().is_err());
        assert!(
            channel
                .request(Request::States, Value::Null)
                .now_or_never()
                .unwrap()
                .is_err()
        );
        assert_eq!(*trace.events.borrow(), ["arm", "send", "cancel"]);
        trace.confirmation.replace(Some(stored));
        trace.confirming.set(false);
        assert!(
            opening
                .now_or_never()
                .unwrap()
                .unwrap_err()
                .contains(expected)
        );
        assert!(channel.negotiated().is_err());
        assert_eq!(
            *trace.events.borrow(),
            ["arm", "send", "cancel", "detach", "disconnect"]
        );
    }
}
