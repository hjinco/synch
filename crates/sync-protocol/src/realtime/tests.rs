use super::*;

pub(super) fn frames() -> Value {
    serde_json::from_str(include_str!(
        "../../../../packages/sync-runtime/tests/fixtures/realtime.json"
    ))
    .unwrap()
}

fn receive(s: &mut Session<u32>, frame: &Value) -> Event<u32> {
    s.receive(
        frame["type"].as_str().unwrap(),
        frame["requestId"].as_str(),
        || frame.clone(),
    )
}

fn connected() -> Session<u32> {
    let mut s = Session::default();
    let frames = frames();
    let ticket = s.begin(Request::Hello, 1).unwrap();
    assert_eq!(ticket.id, frames["hello"]["requestId"]);
    assert_eq!(
        receive(&mut s, &frames["helloAck"]),
        Event::Reply(1, Ok(Request::Hello))
    );
    assert_eq!(s.cursor, 6);
    assert_eq!(s.storage.storage_used_bytes, 24_300_000);
    assert_eq!(s.policy.max_file_size_bytes, 3_000_000);
    s
}

#[test]
fn capabilities_are_bound_to_the_local_endpoint_and_the_validated_hello() {
    for deployment in [
        Deployment::Managed,
        Deployment::SelfHosted,
        Deployment::Unknown,
    ] {
        let mut s = Session::new(deployment);
        assert_eq!(s.capabilities(), None);
        s.begin(Request::Hello, 1).unwrap();
        let mut ack = frames()["helloAck"].take();
        ack["deployment"] = json!("official_cloud");
        ack["apiVersion"] = json!("2026.03.12.10");
        assert_eq!(receive(&mut s, &ack), Event::Reply(1, Ok(Request::Hello)));
        let negotiated = s.negotiated.unwrap();
        assert_eq!(negotiated.protocol, SyncProtocol::V2);
        let initial = negotiated.capabilities;
        assert_eq!(initial.deployment, deployment);
        assert_eq!(initial.api_version, ApiVersion::parse("2026.03.12.10"));
        assert!(initial.presence);

        let mut update = ack;
        update["type"] = json!("policy_updated");
        update["apiVersion"] = json!("2026.04.01");
        update["presenceSupported"] = json!(false);
        update["policy"]["maxFileSizeBytes"] = json!(42);
        assert!(matches!(
            receive(&mut s, &update),
            Event::Notify(Notification::Policy(..))
        ));
        assert_eq!(s.policy.max_file_size_bytes, 42);
        assert_eq!(s.negotiated, Some(negotiated));
    }
}

#[test]
fn missing_or_invalid_legacy_releases_remain_unconfirmed() {
    assert_eq!(connected().capabilities().unwrap().api_version, None);
    for version in [
        Value::Null,
        json!(123),
        json!("2025.02.29"),
        json!("unknown"),
    ] {
        let mut s = Session::new(Deployment::SelfHosted);
        s.begin(Request::Hello, 1).unwrap();
        let mut ack = frames()["helloAck"].take();
        ack["apiVersion"] = version;
        assert_eq!(receive(&mut s, &ack), Event::Reply(1, Ok(Request::Hello)));
        assert_eq!(s.capabilities().unwrap().api_version, None);
        assert_eq!(s.negotiated.unwrap().protocol, SyncProtocol::V2);
    }
}

#[test]
fn interleaved_push_and_reversed_replies_do_not_decode_bulk_payloads() {
    let mut s = connected();
    let frames = frames();
    let commit = s.begin(Request::V2(V2Request::CommitMany), 2).unwrap();
    let list = s.begin(Request::States, 3).unwrap();
    assert_eq!(commit.id, frames["commit"]["requestId"]);
    assert_eq!(
        receive(&mut s, &frames["push"]),
        Event::Notify(Notification::Cursor(7))
    );
    assert_eq!(
        s.receive("entry_states_listed", Some(&list.id), || panic!(
            "copied page"
        )),
        Event::Reply(3, Ok(Request::States))
    );
    assert!(matches!(
        s.receive("entry_states_listed", Some(&list.id), || unreachable!()),
        Event::Error(_)
    ));
    assert_eq!(
        s.receive("commit_mutations_committed", Some(&commit.id), || panic!(
            "copied batch"
        )),
        Event::Reply(2, Ok(Request::V2(V2Request::CommitMany)))
    );
    assert!(s.drain().is_empty());
}

#[test]
fn mismatched_reply_fails_only_its_request() {
    let mut s = connected();
    let ticket = s.begin(Request::Versions, 2).unwrap();
    s.begin(Request::Deleted, 3).unwrap();
    assert_eq!(
        s.receive("local_vault_detached", Some(&ticket.id), || unreachable!()),
        Event::Reply(
            2,
            Err(Fault::invalid(
                "list entry versions did not produce an entry_versions_listed response"
            ))
        )
    );
    assert_eq!(s.drain(), [3]);
}

#[test]
fn old_heartbeat_timer_cannot_expire_a_reused_wire_id() {
    let mut s = connected();
    let first = s.begin(Request::Heartbeat, 2).unwrap();
    assert!(s.begin(Request::Heartbeat, 3).is_none());
    let ack = serde_json::from_str(frames()["heartbeatAck"].as_str().unwrap()).unwrap();
    assert_eq!(receive(&mut s, &ack), Event::Heartbeat(2, Ok(())));
    let second = s.begin(Request::Heartbeat, 4).unwrap();
    assert_eq!(first.id, second.id);
    assert_eq!(s.expired(&first.id, first.serial), None);
    assert_eq!(
        s.expired(&second.id, second.serial),
        Some(Request::Heartbeat)
    );
    assert!(matches!(
        s.receive("commit_rejected", Some(&second.id), || unreachable!()),
        Event::Heartbeat(4, Err(_))
    ));
}

#[test]
fn session_error_drains_in_send_order() {
    let mut s = connected();
    s.begin(Request::States, 2).unwrap();
    s.begin(Request::Heartbeat, 3).unwrap();
    s.begin(Request::Detach, 4).unwrap();
    let fault = close_error(4409, "replaced").unwrap();
    assert_eq!(
        receive(
            &mut s,
            &json!({"type":"session_error","code":"local_vault_replaced","message":"replaced"})
        ),
        Event::SessionError(vec![2, 3, 4], fault)
    );
    assert!(s.drain().is_empty());
    for code in [1013, 4403] {
        assert!(paused(code, "sync paused for vault repair"));
        assert!(!paused(code, "unrelated"));
    }
    assert_eq!(close_error(1000, ""), None);
}

#[test]
fn a_failed_request_does_not_reset_the_live_session() {
    let mut s = connected();
    let initial = s.capabilities().unwrap();
    s.begin(Request::Detach, 2).unwrap();
    let frame = json!({"type":"session_error","code":"detach_failed","message":"retry"});
    assert!(matches!(receive(&mut s, &frame), Event::SessionError(tokens, _) if tokens == [2]));
    assert_eq!(s.capabilities(), Some(initial));
    assert!(s.subscription(Subscription::ClearPresence).is_some());
}

#[test]
fn hello_uses_the_policy_limit_even_when_the_usage_snapshot_is_older() {
    let mut s = Session::<u32>::default();
    let ticket = s.begin(Request::Hello, 1).unwrap();
    let mut ack = frames()["helloAck"].clone();
    ack["requestId"] = json!(ticket.id);
    ack["policy"]["storageLimitBytes"] = json!(1_000_000_000);
    ack["storageStatus"]["storageLimitBytes"] = json!(50_000_000);
    assert_eq!(receive(&mut s, &ack), Event::Reply(1, Ok(Request::Hello)));
    assert_eq!(s.storage.storage_used_bytes, 24_300_000);
    assert_eq!(s.policy.storage_limit_bytes, 1_000_000_000);
    assert_eq!(s.storage.storage_limit_bytes, s.policy.storage_limit_bytes);
}

#[test]
fn invalid_policy_or_usage_never_partially_replaces_session_limits() {
    let mut s = connected();
    let old = (s.policy, s.storage);
    for invalid in [
        json!(-1),
        json!(0.5),
        json!("1"),
        json!(9_007_199_254_740_992u64),
        Value::Null,
    ] {
        let update = json!({"type":"policy_updated","policy":{"storageLimitBytes":60,"maxFileSizeBytes":20},"storageStatus":{"storageUsedBytes":invalid}});
        assert!(matches!(receive(&mut s, &update), Event::Error(_)));
        assert_eq!((s.policy, s.storage), old);
    }
    for policy in [
        Value::Null,
        json!({"storageLimitBytes":60,"maxFileSizeBytes":-1}),
    ] {
        let update = json!({"type":"policy_updated","policy":policy,"storageStatus":{"storageUsedBytes":42}});
        assert!(matches!(receive(&mut s, &update), Event::Error(_)));
        assert_eq!((s.policy, s.storage), old);
    }
    let update = json!({"type":"storage_status_updated","storageStatus":{"storageUsedBytes":42,"storageLimitBytes":1}});
    assert_eq!(
        receive(&mut s, &update),
        Event::Notify(Notification::Storage(Storage {
            storage_used_bytes: 42,
            storage_limit_bytes: old.0.storage_limit_bytes
        }))
    );
}

#[test]
fn presence_requires_negotiation_and_valid_positions_and_caps_unique_ids() {
    let mut s = Session::<u32>::default();
    assert!(s.subscription(Subscription::ClearPresence).is_none());
    assert!(s.subscription(Subscription::WatchStorage).is_some());
    let mut hello = frames()["helloAck"].take();
    hello.as_object_mut().unwrap().remove("presenceSupported");
    s.begin(Request::Hello, 1).unwrap();
    assert_eq!(receive(&mut s, &hello), Event::Reply(1, Ok(Request::Hello)));
    assert!(!s.supports_presence());
    for action in [
        Subscription::WatchPresence(vec!["entry".into()]),
        Subscription::UpdatePresence {
            entry_id: "entry".into(),
            selection: Value::Null,
        },
        Subscription::ClearPresence,
        Subscription::UnwatchPresence,
    ] {
        assert!(s.subscription(action).is_none());
    }
    let mut s = connected();
    let mut ids = vec!["\u{feff}0 ".into(), " ".into()];
    ids.extend((0..120).map(|i| i.to_string()));
    let watch = s.subscription(Subscription::WatchPresence(ids)).unwrap();
    assert_eq!(watch["entryIds"].as_array().unwrap().len(), 100);
    assert_eq!(watch["entryIds"][0], "0");
    assert_eq!(watch["entryIds"][99], "99");
    let mut update = json!({"type":"presence_updated","presenceId":"p","entryId":"e","userId":"u","displayName":"","selection":{"anchor":{"line":0,"ch":0},"head":{"line":0,"ch":3}}});
    assert!(matches!(
        receive(&mut s, &update),
        Event::Notify(Notification::Presence(_))
    ));
    update["selection"]["head"]["line"] = json!(-1);
    assert_eq!(receive(&mut s, &update), Event::Ignore);
}

#[test]
fn failed_restore_leaves_concurrent_batch_pending() {
    let mut s = connected();
    let single = s.begin(Request::V2(V2Request::Restore), 2).unwrap();
    let batch = s.begin(Request::V2(V2Request::RestoreMany), 3).unwrap();
    assert!(matches!(
        s.receive("entry_restore_failed", Some(&single.id), || json!({"code":"not_found","message":"missing"})),
        Event::Reply(2, Err(Fault::Server { code, .. })) if code == "not_found"
    ));
    assert_eq!(
        s.receive("entry_versions_restored", Some(&batch.id), || panic!(
            "copied batch"
        )),
        Event::Reply(3, Ok(Request::V2(V2Request::RestoreMany)))
    );
}

#[test]
fn policy_updates_replace_both_limits_and_govern_subsequent_usage_reports() {
    let mut s = connected();
    let update = json!({"type":"policy_updated","policy":{"storageLimitBytes":60,"maxFileSizeBytes":20},"storageStatus":{"storageUsedBytes":10,"storageLimitBytes":50}});
    let policy = Policy {
        storage_limit_bytes: 60,
        max_file_size_bytes: 20,
    };
    let storage = Storage {
        storage_used_bytes: 10,
        storage_limit_bytes: 60,
    };
    assert_eq!(
        receive(&mut s, &update),
        Event::Notify(Notification::Policy(policy, storage))
    );
    assert_eq!((s.policy, s.storage), (policy, storage));
    let usage = json!({"type":"storage_status_updated","storageStatus":{"storageUsedBytes":12,"storageLimitBytes":50}});
    assert_eq!(
        receive(&mut s, &usage),
        Event::Notify(Notification::Storage(Storage {
            storage_used_bytes: 12,
            ..storage
        }))
    );
}

#[test]
fn handshake_uses_the_shared_server_protocol() {
    use crate::transport::{SOCKET, socket_url};
    let f = frames();
    assert_eq!(
        socket_url(
            f["apiBaseUrl"].as_str().unwrap(),
            f["vaultId"].as_str().unwrap()
        )
        .unwrap(),
        f["url"]
    );
    assert_eq!(SOCKET.protocol, f["protocols"][0]);
    assert_eq!(
        format!("{}{}", SOCKET.auth_prefix, f["token"].as_str().unwrap()),
        f["protocols"][1]
    );
}

#[test]
fn a_second_hello_cannot_replace_the_negotiated_protocol_or_policy() {
    let mut s = connected();
    let initial = s.negotiated.unwrap();
    assert_eq!(initial.protocol, SyncProtocol::V2);
    let policy = s.policy;
    let mut ack = frames()["helloAck"].take();
    ack["requestId"] = json!(s.begin(Request::Hello, 2).unwrap().id);
    ack["apiVersion"] = json!("2026.12.15");
    ack["policy"]["maxFileSizeBytes"] = json!(0);
    assert!(matches!(receive(&mut s, &ack), Event::Reply(2, Err(_))));
    assert_eq!(s.negotiated, Some(initial));
    assert_eq!(s.policy, policy);
}

#[test]
fn missing_version_only_allows_self_hosted_servers_during_grace_before_cutover() {
    let mut ack = frames()["helloAck"].take();
    ack.as_object_mut().unwrap().remove("apiVersion");
    for deployment in [
        Deployment::SelfHosted,
        Deployment::Managed,
        Deployment::Unknown,
    ] {
        for saved in [
            DeploymentState::Unknown,
            DeploymentState::V2,
            DeploymentState::V3,
        ] {
            for grace in [None, Some(UpgradeGrace::new("2026.12.14", 2026, 12, 15))] {
                let rollout = Rollout {
                    first_v3: "2026.12.15",
                    self_hosted_grace: grace,
                };
                let selected = NegotiatedSession::select(deployment, &ack, Some(rollout), saved);
                if deployment == Deployment::SelfHosted
                    && saved != DeploymentState::V3
                    && grace.is_some()
                {
                    assert_eq!(selected.unwrap().protocol, SyncProtocol::V2);
                } else {
                    assert!(
                        matches!(selected, Err(Fault::Server { code, .. }) if code == "server_update_required")
                    );
                }
            }
        }
    }
}

#[test]
fn rollout_limits_legacy_sync_to_eligible_deployments() {
    use Deployment::*;
    use SyncProtocol::*;
    let grace = Rollout {
        first_v3: "2027.01.01.10",
        self_hosted_grace: Some(crate::realtime::UpgradeGrace::new("2026.12.15", 2027, 1, 1)),
    };
    let required = Rollout {
        self_hosted_grace: None,
        ..grace
    };
    for (deployment, release, policy, expected) in [
        (SelfHosted, json!("2026.12.15"), grace, Some(V2)),
        (SelfHosted, json!("2026.12.14.5"), grace, None),
        (SelfHosted, json!("2027.01.01.9"), grace, Some(V2)),
        (SelfHosted, json!("2027.01.01.10"), grace, Some(V3)),
        (SelfHosted, json!("2027.01.01.9"), required, None),
        (SelfHosted, json!("2027.01.02"), required, Some(V3)),
        (Managed, json!("2027.01.01.9"), grace, None),
        (Managed, json!("2027.01.01.10"), grace, Some(V3)),
        (Unknown, json!("2026.12.15"), grace, None),
        (SelfHosted, Value::Null, grace, None),
        (SelfHosted, json!("2027.02.29"), grace, None),
        (SelfHosted, json!(20270101), grace, None),
    ] {
        let mut session = Session::new(deployment);
        session.rollout = Some(policy);
        session.begin(Request::Hello, 1).unwrap();
        let mut ack = frames()["helloAck"].take();
        ack["apiVersion"] = release;
        let reply = receive(&mut session, &ack);
        if expected.is_some() {
            assert_eq!(reply, Event::Reply(1, Ok(Request::Hello)));
        } else {
            assert!(
                matches!(reply, Event::Reply(1, Err(Fault::Server { code, .. })) if code == "server_update_required")
            );
            assert_eq!(session.cursor, 0);
            assert_eq!(session.policy, Policy::default());
        }
        assert_eq!(session.negotiated.map(|s| s.protocol), expected);
    }
}
