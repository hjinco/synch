use serde_json::json;

use super::*;

const AT: &str = "2026-08-07T00:00:00.000Z";

fn lines(events: &[Value]) -> Vec<String> {
    events
        .iter()
        .map(|e| line(&event(e, AT).expect("known event")))
        .collect()
}

fn message(text: &str) -> String {
    let parts = ErrorParts {
        name: "Error",
        code: "",
        status: None,
        message: text,
    };
    let record = error("auto_sync", None, parts, AT);
    match record.details.iter().find(|(key, _)| key == "message") {
        Some((_, Detail::Text(text))) => text.clone(),
        _ => String::new(),
    }
}

#[test]
fn formats_typed_events_into_a_stable_text() {
    let records: Vec<Record> = [
        json!({"type": "sync_started", "source": "manual"}),
        json!({"type": "sync_reconciled", "source": "manual", "filesScanned": 3,
            "filesQueuedForUpsert": 1, "filesQueuedForDelete": 2}),
    ]
    .iter()
    .map(|e| event(e, AT).unwrap())
    .collect();
    assert_eq!(
        text("0.3.3", &records),
        [
            "Synch sync diagnostics",
            "pluginVersion=\"0.3.3\"",
            "entries=2",
            "",
            "[2026-08-07T00:00:00.000Z] INFO sync_started source=\"manual\"",
            "[2026-08-07T00:00:00.000Z] INFO sync_reconciled source=\"manual\" filesScanned=3 filesQueuedForUpsert=1 filesQueuedForDelete=2",
        ]
        .join("\n")
    );
    assert_eq!(
        text("0.3.3", &[]),
        "Synch sync diagnostics\npluginVersion=\"0.3.3\"\nentries=0"
    );
}

#[test]
fn records_successful_timestamp_rechecks_without_file_contents_or_digests() {
    let got = lines(&[
        json!({
            "type": "file_snapshot_reverified", "path": "note.md", "stage": "verify",
            "expectedCtime": 10, "actualCtime": 11, "hashMatched": true,
            "hash": "private", "contents": "private"
        }),
        json!({
            "type": "file_snapshot_reverified", "path": "photo.bin", "stage": "attachment",
            "expectedMtime": 12, "actualMtime": 13, "hashMatched": true,
            "hash": "private", "contents": "private"
        }),
    ]);
    assert_eq!(
        got,
        [
            format!(
                r#"[{AT}] INFO file_snapshot_reverified path="note.md" stage="verify" expectedCtime=10 actualCtime=11 hashMatched=true"#
            ),
            format!(
                r#"[{AT}] INFO file_snapshot_reverified path="photo.bin" stage="attachment" expectedMtime=12 actualMtime=13 hashMatched=true"#
            ),
        ]
    );
}

#[test]
fn records_file_flow_and_omits_absent_optional_fields() {
    let got = lines(&[
        json!({"type": "local_file_queued", "operation": "modify", "path": "Projects/plan.md", "source": "event"}),
        json!({"type": "local_file_queued", "operation": "modify", "path": "a.md", "oldPath": ""}),
        json!({"type": "file_sync_completed", "direction": "upload", "operation": "upsert",
            "path": "Projects/plan.md", "revision": 12}),
        json!({"type": "file_sync_failed", "direction": "local", "operation": "rename",
            "path": "b.md", "oldPath": "a.md", "reason": "apply_failed"}),
        json!({"type": "file_transfer_stage", "direction": "upload", "operationId": 7,
            "stage": "read", "status": "started", "path": "a.md", "sizeBytes": null}),
        json!({"type": "file_transfer_stage", "direction": "upload", "operationId": 7,
            "stage": "read", "status": "failed"}),
        json!({"type": "retry_scheduled", "attempt": 2, "delayMs": 1500.5}),
        json!({"type": "installation_deferred", "reason": "unsupported_write"}),
    ]);
    let tail = |l: &String| l.split_once("] ").unwrap().1.to_owned();
    assert_eq!(
        got.iter().map(tail).collect::<Vec<_>>(),
        [
            "INFO local_file_queued operation=\"modify\" path=\"Projects/plan.md\" source=\"event\"",
            "INFO local_file_queued operation=\"modify\" path=\"a.md\"",
            "INFO file_sync_completed direction=\"upload\" operation=\"upsert\" path=\"Projects/plan.md\" revision=12",
            "ERROR file_sync_failed direction=\"local\" operation=\"rename\" path=\"b.md\" oldPath=\"a.md\" reason=\"apply_failed\"",
            "INFO file_transfer_stage direction=\"upload\" operationId=7 stage=\"read\" status=\"started\" path=\"a.md\" sizeBytes=\"unknown\"",
            "ERROR file_transfer_stage direction=\"upload\" operationId=7 stage=\"read\" status=\"failed\"",
            "WARN retry_scheduled attempt=2 delayMs=1500.5",
            "WARN installation_deferred reason=\"unsupported_write\"",
        ]
    );
    assert!(event(&json!({"type": "unknown"}), AT).is_none());
}

#[test]
fn keeps_only_allowlisted_error_names_and_codes() {
    let record = |name, code, status| {
        let parts = ErrorParts {
            name,
            code,
            status,
            message: "",
        };
        line(&error("auto_sync", Some("offline"), parts, AT))
    };
    assert_eq!(
        record("OperationError", "token_expired", Some(401.0)),
        format!(
            "[{AT}] WARN sync_error phase=\"auto_sync\" classification=\"offline\" name=\"OperationError\" status=401"
        )
    );
    assert!(record("SecretError", "http_503", None).contains("name=\"Error\" code=\"http_503\""));
    assert!(!record("Error", "http_50", None).contains("code="));
    assert!(record("Error", "stale_revision", None).contains("code=\"stale_revision\""));
    assert!(
        record("Error", sync_protocol::realtime::CURSOR_AHEAD, None)
            .contains("code=\"cursor_ahead_of_server\"")
    );
    assert!(!record("Error", "cursor_ahead_of_server_extra", None).contains("code="));
}

#[test]
fn redacts_credentials_in_messages() {
    assert_eq!(
        message(
            "request failed accessToken=access-secret refreshToken=refresh-secret clientSecret=client-secret path=Folder/note.md"
        ),
        "request failed accessToken=<redacted> refreshToken=<redacted> clientSecret=<redacted> path=Folder/note.md"
    );
    let redacted = message(
        "request failed Bearer bearer-secret\nAuthorization: Basic dXNlcjpwYXNz\ntoken eyJheader.payload.signature",
    );
    assert_eq!(
        redacted,
        "request failed Bearer <redacted> Authorization: <redacted> token <redacted>"
    );
    assert_eq!(
        message("api-key: 'a b' vault_key=\"x y\" PASSWORD = hunter2&next session_token=,"),
        "api-key: <redacted> vault_key=<redacted> PASSWORD = <redacted>&next session_token=,"
    );
    // Words that only contain a keyword keep their text.
    assert_eq!(
        message("unauthorization: kept xbearer kept"),
        "unauthorization: kept xbearer kept"
    );
    assert_eq!(message("bearer , token"), "bearer , token");
    assert_eq!(message("eyJa.b.c-"), "<redacted>-");
    assert_eq!(message("eyJ.b.c"), "eyJ.b.c");
}

#[test]
fn flattens_control_characters_and_bounds_messages_in_utf16_units() {
    assert_eq!(
        message("  first line\nsecond\u{7f}line\u{feff}"),
        "first line second line"
    );
    let long = message(&format!("first line\nsecond line {}", "x".repeat(400)));
    assert!(long.starts_with("first line second line "));
    assert_eq!(long.encode_utf16().count(), 300);
    assert!(long.ends_with('…'));
    // A character outside the BMP is two units and is never split.
    let emoji = message(&"😀".repeat(200));
    assert_eq!(emoji.encode_utf16().count(), 299);
    assert!(emoji.ends_with('…'));
}

#[test]
fn prints_numbers_as_javascript_does() {
    assert_eq!(number(12.0), "12");
    assert_eq!(number(-0.0), "0");
    assert_eq!(number(0.5), "0.5");
    assert_eq!(number(f64::NAN), "NaN");
}
