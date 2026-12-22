use super::*;

fn id(n: usize) -> Id {
    format!("00000000-0000-4000-8000-{n:012}").parse().unwrap()
}

fn limits(direction: Direction) -> Limits {
    Limits::new(
        direction,
        BlockBatch {
            max_items: 256,
            max_item_cipher_bytes: 128 * 1024,
        },
        ResourceProfile::Cli,
    )
}

fn upload(n: usize) -> Put {
    Put {
        transfer: id(n),
        mutation: id(n),
        entry: id(n + 10),
        root: id(n + 20),
        base: 0x010203040506,
        checksum: [n as u8; 32],
    }
}

fn download(n: usize) -> Get {
    Get {
        root_id: id(n),
        entry_id: id(n + 10),
        revision: n as u64,
        cipher_bytes: 31 + n,
    }
}

#[test]
fn sbt2_descriptors_precede_all_ciphertext_and_contain_only_the_public_plan() {
    let one = vec![8; 32];
    let two = vec![9; 33];
    let items = [(upload(1), &one), (upload(2), &two)];
    let (r, frame) = put(limits(Direction::Put), &items).unwrap();
    assert_eq!(
        serde_json::to_value(&r).unwrap(),
        json!({
            "method":"PUT", "path":"/v1/sync/transfers/batch",
            "headers":{"content-type":"application/octet-stream"}
        })
    );
    assert_eq!(r.upload, Some(287));
    assert!(!r.accepts_pending);
    assert_eq!(&frame[..6], b"SBT2\0\x02");
    for (index, n) in [1, 2].into_iter().enumerate() {
        let start = 6 + index * 108;
        for (col, key) in [n, n, n + 10, n + 20].into_iter().enumerate() {
            let first = start + col * 16;
            assert_eq!(&frame[first..first + 16], &id(key).bytes());
        }
        assert_eq!(&frame[start + 64..start + 72], &[0, 0, 1, 2, 3, 4, 5, 6]);
        assert_eq!(&frame[start + 72..start + 76], &[0, 0, 0, 31 + n as u8]);
        assert_eq!(&frame[start + 76..start + 108], &[n as u8; 32]);
    }
    assert_eq!(&frame[222..254], &one);
    assert_eq!(&frame[254..], &two);
}

#[test]
fn batch_limits_use_ciphertext_and_include_framing() {
    let put_limits = limits(Direction::Put);
    assert_eq!(put_limits.max_items(), 100);
    let empty = vec![0; OVERHEAD];
    let items: Vec<_> = (1..=101).map(|n| (upload(n), &empty)).collect();
    assert!(put(put_limits, &items[..100]).is_ok());
    assert!(put(put_limits, &items).is_err());
    let mobile = Limits::new(
        Direction::Get,
        BlockBatch {
            max_items: 256,
            max_item_cipher_bytes: 131072,
        },
        ResourceProfile::ObsidianMobile,
    );
    assert_eq!(mobile.max_items(), 100);
    assert_eq!(mobile.payload_limit(), 512 * 1024 - 6);
    assert!(get(mobile, &[download(1); 100]).is_ok());
    assert!(get(mobile, &[download(1); 101]).is_err());
    assert!(get(mobile, &[download(1)]).is_err());
    let small = Limits::new(
        Direction::Get,
        BlockBatch {
            max_items: 2,
            max_item_cipher_bytes: 32,
        },
        ResourceProfile::ObsidianDesktop,
    );
    assert!(get(small, &[download(1); 2]).is_ok());
    assert!(get(small, &[download(1); 3]).is_err());
    assert!(get(small, &[download(1), download(2)]).is_err());
    assert!(get(put_limits, &[download(1); 2]).is_err());
    let mut refs = [Get {
        cipher_bytes: 131072,
        ..download(1)
    }; 4];
    assert!(get(mobile, &refs).is_err());
    refs[3].cipher_bytes -= 6 + 8 * 4;
    assert_eq!(
        get(mobile, &refs).unwrap().download_limit(),
        Some(512 * 1024)
    );
    refs[3].cipher_bytes += 1;
    assert!(get(mobile, &refs).is_err());
    for size in [31, 32, 131071, 131072, 131073] {
        let data = vec![0; size];
        assert_eq!(
            put(put_limits, &[(upload(1), &data), (upload(2), &data)]).is_ok(),
            (32..=131072).contains(&size)
        );
    }
    let data = vec![0; 131072];
    let items: Vec<_> = (1..=8).map(|n| (upload(n), &data)).collect();
    assert!(put(put_limits, &items[..7]).is_ok());
    assert!(put(put_limits, &items).is_err());
}

#[test]
fn invalid_uploads_are_rejected_before_dispatch() {
    let a = upload(1);
    let b = upload(2);
    let data = vec![0; 32];
    for invalid in [
        Put {
            transfer: a.transfer,
            ..b
        },
        Put {
            mutation: a.mutation,
            ..b
        },
        Put { root: a.root, ..b },
        Put {
            entry: a.entry,
            ..b
        },
        Put {
            base: MAX_SAFE_INTEGER,
            ..b
        },
    ] {
        assert!(put(limits(Direction::Put), &[(a, &data), (invalid, &data)]).is_err());
    }
}

#[test]
fn upload_results_are_matched_by_both_ids_even_when_reordered() {
    let plans: Vec<_> = (1..=5).map(upload).collect();
    let mut results = json!({"results":[
        {"transferId":id(5),"mutationId":id(5),"status":"not_attempted"},
        {"transferId":id(4),"mutationId":id(4),"status":"rejected","code":"quota_exceeded"},
        {"transferId":id(3),"mutationId":id(3),"status":"receipt","revision":plans[2].base+1,"cursor":8},
        {"transferId":id(2),"mutationId":id(2),"status":"pending","expiresAt":9},
        {"transferId":id(1),"mutationId":id(1),"status":"sealed","expiresAt":9}
    ]});
    assert_eq!(
        outcomes(&plans, results.clone()).unwrap(),
        [
            Outcome::Sealed,
            Outcome::Pending,
            Outcome::Receipt,
            Outcome::Rejected("quota_exceeded".into()),
            Outcome::NotAttempted
        ]
    );
    for (index, key, value) in [
        (0, "mutationId", json!(id(3))),
        (1, "transferId", json!(id(3))),
        (1, "code", json!("")),
        (2, "revision", json!(8)),
        (2, "cursor", json!(0)),
        (3, "expiresAt", Value::Null),
        (4, "status", json!("fake")),
    ] {
        let mut bad = results.clone();
        bad["results"][index][key] = value;
        assert!(outcomes(&plans, bad).is_err());
    }
    results["results"][1] = results["results"][0].clone();
    assert!(outcomes(&plans, results.clone()).is_err());
    results["results"].as_array_mut().unwrap().pop();
    assert!(outcomes(&plans, results).is_err());
}

fn response() -> Vec<u8> {
    let mut frame = b"SGB1\0\x02".to_vec();
    frame.extend_from_slice(&[0, 1, 0, 13, 0, 0, 0, 0]);
    frame.extend_from_slice(b"not_attempted");
    frame.extend_from_slice(&[0, 0, 0, 0, 0, 0, 0, 32]);
    frame.extend_from_slice(&[42; 32]);
    frame
}

#[test]
fn sgb1_is_bound_to_the_request_index_and_predicted_size() {
    let items = [download(1), download(2)];
    let limits = limits(Direction::Get);
    let request = get(limits, &items).unwrap();
    assert_eq!(request.path(), "/v1/sync/roots/batch");
    assert_eq!(request.method(), "POST");
    assert_eq!(request.download_limit(), Some(278));
    assert_eq!(
        serde_json::from_str::<Value>(request.json_body().unwrap()).unwrap(),
        json!({"items":[
            {"rootId":id(1),"entryId":id(11),"revision":1},
            {"rootId":id(2),"entryId":id(12),"revision":2}
        ]})
    );
    assert_eq!(
        blocks(limits, &items, &response()).unwrap(),
        [Ok(vec![42; 32]), Err("not_attempted".into())]
    );
    assert!(
        get(
            limits,
            &[
                Get {
                    revision: 0,
                    ..items[0]
                },
                items[1]
            ]
        )
        .is_err()
    );
}

#[test]
fn sgb1_rejects_all_truncations_trailing_bytes_and_untrustworthy_records() {
    let items = [download(1), download(2)];
    let invalid = |frame: &Vec<u8>| assert!(blocks(limits(Direction::Get), &items, frame).is_err());
    let frame = response();
    for i in 0..frame.len() {
        invalid(&frame[..i].to_vec());
    }
    for (at, byte) in [
        (0, b'X'),
        (5, 1),
        (5, 3),
        (7, 2),
        (7, 0),
        (9, 0),
        (9, 129),
        (13, 1),
        (14, 0xff),
        (14, 0),
        (28, 1),
        (30, 1),
        (31, 255),
        (34, 31),
        (34, 33),
    ] {
        let mut bad = frame.clone();
        bad[at] = byte;
        invalid(&bad);
    }
    let mut extra = frame;
    extra.push(0);
    invalid(&extra);
}
