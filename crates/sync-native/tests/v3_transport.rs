//! Exercise actual HTTP requests, including a token refresh between attempts.
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    thread,
};
use sync_content::ContentRef;
use sync_native::{Error, access::Access};
use sync_protocol::{
    realtime::{Capabilities, Deployment, NegotiatedSession, SyncProtocol},
    transport::v3::{Reply, Root, Upload, direct},
};

#[tokio::test]
async fn transfer_replays_ciphertext_only_on_auth_refresh_and_limits_direct_reads() {
    let id = |n: u8| format!("00000000-0000-4000-8000-{n:012}").parse().unwrap();
    let upload = Upload {
        transfer: id(1),
        root: id(2),
    };
    let entry = id(3);
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let token = |value: &str| {
            format!(
                r#"{{"token":"{value}","expiresAt":4102444800,"vaultId":"v","localVaultId":"l"}}"#
            )
        };
        for (i, (status, response)) in [
            (200, token("old")),
            (401, "{}".into()),
            (200, token("fresh")),
            (200, r#"{"phase":"sealed"}"#.into()),
            (200, "x".repeat(32)),
            (200, "x".repeat(33)),
            (200, "x".repeat(35)),
            (404, r#"{"error":"upload_not_found"}"#.into()),
        ]
        .into_iter()
        .enumerate()
        {
            let (mut stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(&stream);
            let mut lines = (&mut reader).lines().map(Result::unwrap);
            let line = lines.next().unwrap();
            let headers = lines.take_while(|l| !l.is_empty()).collect::<Vec<_>>();
            let len = headers
                .iter()
                .find_map(|s| s.strip_prefix("content-length: "))
                .unwrap_or("0")
                .parse()
                .unwrap();
            let mut body = vec![0; len];
            reader.read_exact(&mut body).unwrap();
            let auth = match i {
                0 | 2 => "session",
                1 => "old",
                _ => "fresh",
            };
            assert!(headers.contains(&format!("authorization: Bearer {auth}")));
            match i {
                0 | 2 => assert_eq!(line, "POST /v1/sync/token HTTP/1.1"),
                1 | 3 => {
                    assert_eq!(
                        line,
                        format!("PUT /v1/sync/transfers/{} HTTP/1.1", upload.transfer)
                    );
                    assert!(headers.contains(&"x-synch-cipher-bytes: 32".to_string()));
                    assert_eq!(body, vec![1; 32]);
                }
                4..=6 => assert_eq!(
                    line,
                    format!(
                        "GET /v1/sync/roots/{0}/objects/{0}?entryId={entry}&revision=1 HTTP/1.1",
                        upload.root
                    )
                ),
                _ => assert_eq!(
                    line,
                    format!("GET /v1/sync/transfers/{} HTTP/1.1", upload.transfer)
                ),
            }
            if i == 6 {
                write!(stream, "HTTP/1.1 200 Test\r\nConnection: close\r\nTransfer-Encoding: chunked\r\n\r\n21\r\n{}\r\n2\r\nxx\r\n0\r\n\r\n", &response[..33]).unwrap();
                continue;
            }
            write!(stream, "HTTP/1.1 {status} Test\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{response}",response.len()).unwrap();
        }
    });
    let access = Access::new(base, "v".into(), "l".into(), "session".to_owned().into()).unwrap();
    let admit = || {
        Ok(NegotiatedSession {
            capabilities: Capabilities {
                block_put_batch: None,
                block_get_batch: None,
                deployment: Deployment::SelfHosted,
                api_version: None,
                presence: false,
            },
            protocol: SyncProtocol::V3,
        })
    };
    let put = upload
        .begin(entry, id(4), 0, 32, Root::Block([0; 32]))
        .unwrap();
    let ack = put.send(&access, Some(&vec![1; 32]), admit).await.unwrap();
    assert!(matches!(ack,Reply::Json(v) if v["phase"]=="sealed"));
    let get = direct(ContentRef::Block(upload.root), entry, 1, 32).unwrap();
    assert!(
        matches!(get.send(&access,None,admit).await,Ok(Reply::Ciphertext(b)) if b==vec![b'x';32])
    );
    assert!(matches!(
        get.send(&access, None, admit).await,
        Err(Error::Local(_))
    ));
    let chunked = direct(ContentRef::Block(upload.root), entry, 1, 35).unwrap();
    let Reply::Ciphertext(bytes) = chunked.send(&access, None, admit).await.unwrap() else {
        panic!("expected ciphertext");
    };
    assert_eq!(bytes, vec![b'x'; 35]);
    assert_eq!(bytes.capacity(), 35);
    assert!(
        matches!(upload.status(None,None).unwrap().send(&access,None,admit).await,
        Err(Error::Remote{status:Some(404),code,..}) if code=="upload_not_found")
    );
    server.join().unwrap();
}

#[tokio::test]
async fn v2_download_checks_headers_and_each_chunk_against_the_grant() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let server = thread::spawn(move || {
        let token = r#"{"token":"fresh","expiresAt":4102444800,"vaultId":"v","localVaultId":"l"}"#;
        for response in [
            format!("Content-Length: {}\r\n\r\n{token}", token.len()),
            // Reject from the headers even if the body never arrives.
            "Content-Length: 9\r\n\r\n".into(),
            "Transfer-Encoding: chunked\r\n\r\n5\r\nabcde\r\n4\r\nfghi\r\n0\r\n\r\n".into(),
            "Transfer-Encoding: chunked\r\n\r\n5\r\nabcde\r\n3\r\nfgh\r\n0\r\n\r\n".into(),
            "Content-Length: 8\r\n\r\nabcdefgh".into(),
        ] {
            let (mut socket, _) = listener.accept().unwrap();
            for line in BufReader::new(&socket).lines() {
                if line.unwrap().is_empty() {
                    break;
                }
            }
            write!(socket, "HTTP/1.1 200 OK\r\nConnection: close\r\n{response}").unwrap();
        }
    });
    let access = Access::new(base, "v".into(), "l".into(), "session".to_owned().into()).unwrap();
    for _ in 0..2 {
        assert!(
            matches!(access.download("b",8,&|| Ok(())).await, Err(Error::Local(s)) if s.contains("exceeds its bound"))
        );
    }
    for limit in [20, 8] {
        let bytes = access.download("b", limit, &|| Ok(())).await.unwrap();
        assert_eq!(bytes, b"abcdefgh");
        assert_eq!(bytes.capacity(), 8);
    }
    server.join().unwrap();
}
