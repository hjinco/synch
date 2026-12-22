use std::{
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    process::Command,
    thread,
};

#[test]
fn status_reads_health_without_login_and_tolerates_legacy_servers() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}/synch", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        for body in [
            r#"{"ok":true,"service":"synch-api","version":"2026.12.13.1"}"#,
            r#"{"ok":true,"service":"synch-api"}"#,
        ] {
            let (mut stream, _) = listener.accept().unwrap();
            let mut lines = BufReader::new(&stream).lines().map(Result::unwrap);
            assert_eq!(lines.next().unwrap(), "GET /synch/health HTTP/1.1");
            for line in lines.take_while(|l| !l.is_empty()) {
                assert!(!line.to_lowercase().starts_with("authorization:"));
            }
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    let dir = std::env::temp_dir().join(format!("synch-status-{}", std::process::id()));
    std::fs::create_dir(&dir).unwrap();
    for expected in ["2026.12.13.1", "unknown"] {
        let output = Command::new(env!("CARGO_BIN_EXE_synch"))
            .env("SYNCH_DATA_DIR", &dir)
            .args(["--api-url", &base, "status"])
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        let stdout = String::from_utf8(output.stdout).unwrap();
        assert!(stdout.contains(&format!("Server version: {expected}")));
        assert!(stdout.contains("Account: not signed in"));
    }
    server.join().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(not(synch_adaptive_e2e))]
#[test]
fn ordinary_cli_rejects_test_only_local_snapshots() {
    let output = Command::new(env!("CARGO_BIN_EXE_synch"))
        .env(
            "SYNCH_DATA_DIR",
            std::env::temp_dir().join("synch-no-snapshot"),
        )
        .env("SYNCH_TEST_SHARED", "1")
        .args(["status", "--local-snapshot", "--api-url", "offline"])
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
    assert!(
        String::from_utf8(output.stderr)
            .unwrap()
            .contains("--local-snapshot")
    );
}
