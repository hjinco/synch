use std::{
    fs,
    io::{BufRead, BufReader, Write},
    net::TcpListener,
    process::{Command, Stdio},
    sync::Arc,
    thread,
};

fn spawn_mock_server(responses: Vec<(&'static str, String)>) -> (String, thread::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let handle = thread::spawn(move || {
        for (expected_path, body) in responses {
            let (mut stream, _) = listener.accept().unwrap();
            let mut lines = BufReader::new(&stream).lines().map(Result::unwrap);
            let request_line = lines.next().unwrap();
            let path = request_line.split_whitespace().nth(1).unwrap_or("");
            assert_eq!(path, expected_path, "unexpected request: {request_line}");
            for _ in lines.take_while(|l| !l.is_empty()) {}
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        }
    });
    (base, handle)
}

#[test]
fn vault_list_connect_wrong_password_and_disconnect_flow() {
    let vault_id = "11111111-1111-1111-1111-111111111111";
    let user_id = "user-1";
    let envelope = sync_native::Executor::default()
        .run(vault_crypto::wrap_password(
            &vault_crypto::NativeHost,
            b"correct-passphrase",
            &[42u8; 32],
            Some(vault_crypto::Binding {
                vault_id: vault_id.into(),
                user_id: user_id.into(),
            }),
            vault_crypto::KdfOptions::default(),
        ))
        .unwrap();
    let session_body =
        serde_json::json!({ "user": { "id": user_id, "email": "dev@example.com" } }).to_string();
    let list_body = serde_json::json!({
        "vaults": [
            { "id": vault_id, "name": "Dev Notes" }
        ]
    })
    .to_string();
    let bootstrap_body = Arc::new(
        serde_json::json!({
            "vault": { "id": vault_id },
            "wrappers": [
                {
                    "kind": "password",
                    "userId": user_id,
                    "revokedAt": null,
                    "envelope": envelope,
                }
            ]
        })
        .to_string(),
    );
    let bootstrap_path: &'static str =
        Box::leak(format!("/v1/vaults/{vault_id}/bootstrap").into_boxed_str());

    let (base, server) = spawn_mock_server(vec![
        // 1. vault list
        ("/v1/vaults", list_body.clone()),
        // 2. vault connect --vault-id with wrong password
        ("/v1/auth/get-session", session_body.clone()),
        (bootstrap_path, (*bootstrap_body).clone()),
        // 3. vault connect by name with correct password
        ("/v1/auth/get-session", session_body.clone()),
        ("/v1/vaults", list_body),
        (bootstrap_path, (*bootstrap_body).clone()),
    ]);

    let root = std::env::temp_dir().join(format!("synch-cli-onboarding-{}", std::process::id()));
    let _ = fs::remove_dir_all(&root);
    let data_dir = root.join("data");
    let vault_dir = root.join("vault");
    fs::create_dir_all(&data_dir).unwrap();
    fs::create_dir_all(&vault_dir).unwrap();

    fs::write(
        data_dir.join("credentials.json"),
        serde_json::json!({
            "apiBaseUrl": base,
            "sessionToken": "test-token",
            "vaults": {}
        })
        .to_string(),
    )
    .unwrap();

    // 1. synch vault list
    let list_out = Command::new(env!("CARGO_BIN_EXE_synch"))
        .env("SYNCH_DATA_DIR", &data_dir)
        .args(["vault", "list"])
        .output()
        .unwrap();
    assert!(list_out.status.success(), "{list_out:?}");
    let list_stdout = String::from_utf8(list_out.stdout).unwrap();
    assert!(list_stdout.contains(vault_id));
    assert!(list_stdout.contains("Dev Notes"));

    // 2. synch vault connect --vault-id with wrong password -> friendly message
    let mut wrong_child = Command::new(env!("CARGO_BIN_EXE_synch"))
        .env("SYNCH_DATA_DIR", &data_dir)
        .args([
            "--vault",
            vault_dir.to_str().unwrap(),
            "vault",
            "connect",
            "--vault-id",
            vault_id,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    wrong_child
        .stdin
        .take()
        .unwrap()
        .write_all(b"wrong-passphrase\n")
        .unwrap();
    let wrong_out = wrong_child.wait_with_output().unwrap();
    assert!(!wrong_out.status.success());
    let wrong_stderr = String::from_utf8(wrong_out.stderr).unwrap();
    assert!(
        wrong_stderr.contains("Unable to unlock vault. Check the password and try again."),
        "unexpected stderr: {wrong_stderr}"
    );
    assert!(!wrong_stderr.contains("Vault key authentication failed"));

    // 3. synch vault connect <name> with correct piped password
    let mut ok_child = Command::new(env!("CARGO_BIN_EXE_synch"))
        .env("SYNCH_DATA_DIR", &data_dir)
        .args([
            "--vault",
            vault_dir.to_str().unwrap(),
            "vault",
            "connect",
            "Dev Notes",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    ok_child
        .stdin
        .take()
        .unwrap()
        .write_all(b"correct-passphrase\n")
        .unwrap();
    let ok_out = ok_child.wait_with_output().unwrap();
    assert!(ok_out.status.success(), "{ok_out:?}");
    let creds_after_connect: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(data_dir.join("credentials.json")).unwrap())
            .unwrap();
    assert_eq!(creds_after_connect["vaults"].as_object().unwrap().len(), 1);

    // 4. synch vault disconnect removes the saved vault key
    let disc_out = Command::new(env!("CARGO_BIN_EXE_synch"))
        .env("SYNCH_DATA_DIR", &data_dir)
        .args([
            "--vault",
            vault_dir.to_str().unwrap(),
            "vault",
            "disconnect",
        ])
        .output()
        .unwrap();
    assert!(disc_out.status.success(), "{disc_out:?}");
    let creds_after_disconnect: serde_json::Value =
        serde_json::from_str(&fs::read_to_string(data_dir.join("credentials.json")).unwrap())
            .unwrap();
    assert!(
        creds_after_disconnect["vaults"]
            .as_object()
            .unwrap()
            .is_empty()
    );

    server.join().unwrap();
    fs::remove_dir_all(root).unwrap();
}
