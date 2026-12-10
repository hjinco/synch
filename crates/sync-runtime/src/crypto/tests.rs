use super::*;

type Result<T> = std::result::Result<T, Error<()>>;

fn metadata(value: &str) -> Result<Metadata> {
    parse_metadata(value)
}

fn envelope(value: &str) -> Result<([u8; NONCE_BYTES], Vec<u8>)> {
    parse_envelope(value)
}

fn message<T>(result: Result<T>) -> String {
    match result {
        Err(Error::Format(message)) => message,
        _ => panic!("expected a format error"),
    }
}

#[test]
fn overlapping_operations_keep_separate_keys_and_release_after_the_last_reader() {
    use std::rc::Rc;
    let first = OperationCipher::default();
    assert_eq!(first.get(|| Err("locked")), Err("locked"));
    let reader = first.get(|| Ok::<_, &str>(Rc::new("first"))).unwrap();
    let key = Rc::downgrade(&reader);
    let second = OperationCipher::ready(Rc::new("second"));
    let unexpected = || -> std::result::Result<Rc<&str>, &str> { panic!("reopened key") };
    assert!(Rc::ptr_eq(&reader, &first.get(unexpected).unwrap()));
    assert_eq!(*second.get(unexpected).unwrap(), "second");
    drop(first);
    assert!(key.upgrade().is_some());
    drop(reader);
    assert!(key.upgrade().is_none());
}

#[test]
fn metadata_keeps_the_path_and_trims_the_hash() {
    let parsed = metadata(r#"{"path":" a.md ","hash":" h ","extra":1}"#).unwrap();
    assert_eq!(parsed.path, " a.md ");
    assert_eq!(parsed.hash.as_deref(), Some("h"));
    assert_eq!(metadata(r#"{"path":"a","hash":null}"#).unwrap().hash, None);
}

#[test]
fn metadata_rejects_what_earlier_clients_rejected() {
    for (input, expected) in [
        ("{", "Sync metadata is not valid JSON."),
        ("null", "Sync metadata must decode to an object."),
        ("[]", "Sync metadata is missing a file path."),
        (
            r#"{"path":"\ufeff ","hash":"h"}"#,
            "Sync metadata is missing a file path.",
        ),
        (
            r#"{"path":1,"hash":"h"}"#,
            "Sync metadata is missing a file path.",
        ),
        (r#"{"path":"a"}"#, "Sync metadata is missing a hash."),
        (
            r#"{"path":"a","hash":" "}"#,
            "Sync metadata hash must be a non-empty string or null.",
        ),
        (
            r#"{"path":"a","hash":1}"#,
            "Sync metadata hash must be a non-empty string or null.",
        ),
    ] {
        assert_eq!(message(metadata(input)), expected, "{input}");
    }
    // `trim` in JavaScript keeps U+0085.
    assert!(metadata(r#"{"path":"\u0085","hash":null}"#).is_ok());
}

#[test]
fn envelopes_decode_like_atob() {
    let (nonce, ciphertext) =
        envelope(r#"{"version":1.0,"nonce":"AAAAAAAA AAAAAAAA","ciphertext":"AQI"}"#).unwrap();
    assert_eq!(nonce, [0; NONCE_BYTES]);
    assert_eq!(ciphertext, [1, 2]);
}

#[test]
fn envelopes_reject_invalid_fields() {
    let nonce = "AAAAAAAAAAAAAAAA";
    for (input, expected) in [
        ("x".to_owned(), "Encrypted sync payload is not valid JSON."),
        (
            "1".to_owned(),
            "Encrypted sync payload must decode to an object.",
        ),
        (
            "[]".to_owned(),
            "Unsupported sync payload version: unknown.",
        ),
        (
            r#"{"version":2}"#.to_owned(),
            "Unsupported sync payload version: 2.",
        ),
        (
            r#"{"version":"1"}"#.to_owned(),
            "Unsupported sync payload version: 1.",
        ),
        (
            r#"{"version":1,"nonce":" ","ciphertext":"AQ=="}"#.to_owned(),
            "Encrypted sync payload is missing a nonce.",
        ),
        (
            format!(r#"{{"version":1,"nonce":"{nonce}"}}"#),
            "Encrypted sync payload is missing ciphertext.",
        ),
        (
            r#"{"version":1,"nonce":"AAAA","ciphertext":"AQ=="}"#.to_owned(),
            "Encrypted sync payload has an invalid nonce.",
        ),
        (
            format!(r#"{{"version":1,"nonce":"{nonce}","ciphertext":"A"}}"#),
            "Encrypted sync payload is not valid Base64.",
        ),
    ] {
        assert_eq!(message(envelope(&input)), expected, "{input}");
    }
}

#[test]
fn blob_frames_bind_the_blob_id() {
    let frame = BlobFrame::new([7; NONCE_BYTES], "blob-1");
    assert_eq!(&frame.header[..5], b"SYNB\x02");
    assert_eq!(frame.nonce(), [7; NONCE_BYTES]);
    assert_eq!(frame.aad, b"synch.sync-blob\nv2\nblob-1");
    assert_eq!(encrypted_blob_size(3), 36);
}
