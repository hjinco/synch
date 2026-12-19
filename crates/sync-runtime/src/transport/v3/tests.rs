use super::*;
use futures_util::FutureExt;
use serde_json::json;
use std::cell::Cell;
use sync_content::ContentRef;

fn id(n: usize) -> Id {
    format!("00000000-0000-4000-8000-{n:012}").parse().unwrap()
}

fn upload() -> Upload {
    Upload {
        transfer: id(1),
        root: id(2),
    }
}

#[test]
fn block_upload_has_exact_headers_and_reuse_has_no_body() {
    let u = upload();
    let begin = |size, root| u.begin(id(3), id(4), 0, size, root);
    let fresh = begin(32, Root::Block([0x0a; 32])).unwrap();
    assert_eq!(fresh.upload, Some(32));
    assert_eq!(
        serde_json::to_value(fresh).unwrap(),
        json!({
            "method":"PUT","path":format!("/v1/sync/transfers/{}",u.transfer),
            "headers":{
                "content-type":"application/octet-stream","x-synch-entry-id":id(3),
                "x-synch-mutation-id":id(4),"x-synch-base-revision":"0",
                "x-synch-root-kind":"block","x-synch-root-id":u.root,"x-synch-cipher-bytes":"32",
                "x-synch-expected-members":"0","x-synch-reuse-root":"false","x-synch-cipher-sha256":"0a".repeat(32)
            }
        })
    );
    let reused = begin(MAX_BLOCK + 32, Root::ReuseBlock).unwrap();
    assert_eq!(reused.upload, None);
    assert_eq!(reused.headers()["x-synch-reuse-root"], "true");
    assert!(!reused.headers().contains_key("x-synch-cipher-sha256"));
    assert!(begin(31, Root::ReuseBlock).is_err());
    assert!(begin(MAX_BLOCK + 33, Root::ReuseBlock).is_err());
    let manifest = |distinct| {
        begin(
            120,
            Root::Manifest {
                kind: MemberKind::Page,
                distinct,
            },
        )
    };
    let paged = manifest(1024).unwrap();
    assert_eq!(paged.upload, None);
    assert_eq!(paged.headers()["x-synch-member-kind"], "page");
    assert_eq!(paged.headers()["x-synch-expected-members"], "1024");
    assert!(manifest(1025).is_err());
    assert!(manifest(0).is_err());
}

#[test]
fn declaration_and_puts_validate_the_parent_and_members() {
    let u = upload();
    let page = id(3);
    let child = |n| Child {
        blob_id: id(n),
        kind: MemberKind::Block,
        size_bytes: 33,
        intent: Intent::New,
        page_members: None,
    };
    let mut batch: Vec<_> = (4..260).map(child).collect();
    let req = u.declare(page, 3, &batch).unwrap();
    assert!(req.path().ends_with(&format!("/members/{page}/3")));
    let value: Value = serde_json::from_str(req.json_body().unwrap()).unwrap();
    assert_eq!(
        value["children"][0],
        json!({"blobId":id(4),"kind":"block","sizeBytes":33,"intent":"new"})
    );
    batch.push(child(260));
    assert!(u.declare(page, 0, &batch).is_err());
    assert!(u.declare(page, 0, &[child(6), child(5)]).is_err());
    assert!(u.declare(page, 0, &[child(5), child(5)]).is_err());
    assert!(u.declare(page, 0, &[child(3)]).is_err());
    assert!(
        u.declare(
            page,
            0,
            &[Child {
                size_bytes: 32,
                ..child(4)
            }]
        )
        .is_err()
    );
    let mut new_page = Child {
        kind: MemberKind::Page,
        ..child(3)
    };
    assert!(
        u.declare(u.root, 0, std::slice::from_ref(&new_page))
            .is_err()
    );
    new_page.page_members = Some(1024);
    assert!(u.declare(u.root, 0, &[new_page]).is_ok());
    let block = |size| {
        u.put(
            id(4),
            ObjectKind::Block { page: Some(page) },
            size,
            [255; 32],
        )
    };
    assert!(block(32).is_err());
    let put = block(33).unwrap();
    assert!(
        put.path()
            .ends_with(&format!("/objects/{}?pageId={page}", id(4)))
    );
    assert_eq!(put.headers()["x-synch-cipher-sha256"], "ff".repeat(32));
    assert!(u.put(u.root, ObjectKind::Page, 65, [0; 32]).is_err());
    assert!(u.put(u.root, ObjectKind::Manifest, 65, [0; 32]).is_ok());
    assert_eq!(u.cancel().method(), "DELETE");
    assert!(u.renew().path().ends_with("/renew"));
    assert!(u.seal().path().ends_with("/seal"));
}

#[test]
fn direct_reads_and_lease_scoped_requests_cannot_mix_cursors() {
    let u = upload();
    let root = u.root;
    let entry = id(3);
    let r = Read { root, read: id(4) };
    for reference in [ContentRef::Block(root), ContentRef::WholeV2(root)] {
        let d = direct(reference, entry, 1, 64).unwrap();
        assert_eq!(
            d.path(),
            format!("/v1/sync/roots/{root}/objects/{root}?entryId={entry}&revision=1")
        );
        assert!(direct(reference, entry, 0, 64).is_err());
    }
    assert!(direct(ContentRef::Manifest(root), entry, 1, 64).is_err());
    let lease = r.acquire(entry, 3).unwrap();
    assert_eq!(lease.path(), r.release().path());
    assert_eq!(
        lease.json_body().unwrap(),
        json!({"entryId":entry,"revision":3}).to_string()
    );
    let page = id(5);
    let object = r.object(id(6), Some(page), 128).unwrap();
    assert!(
        object
            .path()
            .ends_with(&format!("?readId={}&pageId={page}", r.read))
    );
    assert!(r.object(root, Some(page), 128).is_err());
    let cursor = format!("{root}.{page}.0");
    let members = r.members(Some(page), Some(&cursor)).unwrap();
    assert!(
        members
            .path()
            .ends_with(&format!("&parentId={page}&after={cursor}"))
    );
    assert!(r.members(None, Some(&cursor)).is_err());
    assert!(u.status(Some(page), Some(&cursor)).is_err());
    assert!(
        r.members(Some(page), Some(&(cursor.clone() + "&readId=other")))
            .is_err()
    );
    let cursor = format!("{}.{root}.0", u.transfer);
    let status = u.status(None, Some(&cursor)).unwrap();
    assert!(status.path().ends_with(&format!("?after={cursor}")));
    assert!(u.status(None, Some(&(cursor + "0"))).is_err());
}

struct Mock {
    attempts: Cell<usize>,
    status: u16,
}

impl Host for Mock {
    type Bytes = Vec<u8>;
    type Error = &'static str;
    fn invalid(message: &'static str) -> Self::Error {
        message
    }

    async fn execute(
        &self,
        _: &Request,
        _: Option<&Vec<u8>>,
        _hold: crate::memory::Hold,
        check: Box<dyn Fn() -> Result<()>>,
    ) -> Result<(u16, Reply<Vec<u8>>)> {
        check()?;
        self.attempts.set(self.attempts.get() + 1);
        // Simulate obtaining a replacement credential.
        check()?;
        self.attempts.set(self.attempts.get() + 1);
        Ok((self.status, Reply::Json(json!({"phase":"open"}))))
    }
}

#[test]
fn http_dispatch_rechecks_the_session_and_rejects_unexpected_bodies_and_replies() {
    use crate::realtime::{Capabilities, Deployment};
    let mock = Mock {
        attempts: Cell::new(0),
        status: 202,
    };
    let session = |protocol| NegotiatedSession {
        capabilities: Capabilities {
            deployment: Deployment::SelfHosted,
            api_version: None,
            presence: false,
        },
        protocol,
    };
    let put = upload()
        .begin(id(3), id(4), 0, 32, Root::Block([0; 32]))
        .unwrap();
    let bytes = vec![0; 32];
    let v3 = move || Ok(session(SyncProtocol::V3));
    let v2 = move || Ok(session(SyncProtocol::V2));
    assert!(put.send(&mock, None, v3).now_or_never().unwrap().is_err());
    assert!(
        put.send(&mock, Some(&bytes), v2)
            .now_or_never()
            .unwrap()
            .is_err()
    );
    assert!(
        upload()
            .cancel()
            .send(&mock, Some(&bytes), v3)
            .now_or_never()
            .unwrap()
            .is_err()
    );
    assert_eq!(mock.attempts.get(), 0);

    let checks = Cell::new(0);
    let interrupted = move || {
        checks.set(checks.get() + 1);
        if checks.get() == 3 {
            Err("closed")
        } else {
            v3()
        }
    };
    assert!(matches!(
        put.send(&mock, Some(&bytes), interrupted).now_or_never(),
        Some(Err("closed"))
    ));
    assert_eq!(mock.attempts.get(), 1);
    assert!(matches!(
        put.send(&mock, Some(&bytes), v3).now_or_never(),
        Some(Ok(Reply::Json(_)))
    ));
    assert!(
        upload()
            .seal()
            .send(&mock, None, v3)
            .now_or_never()
            .unwrap()
            .is_err()
    );
}

#[test]
fn legacy_buffer_limit_counts_the_original_envelope_header() {
    let entry = id(1);
    let root = ContentRef::WholeV2(id(2));
    let size = sync_content::crypto::encrypted_blob_size;
    for n in [0, MAX_BLOCK - 1, MAX_BLOCK, MAX_BLOCK + 1, 10 << 20] {
        let request = direct(root, entry, 1, size(n)).unwrap();
        assert_eq!(request.download_limit(), Some(size(n)));
    }
    assert!(direct(root, entry, 1, size(0) - 1).is_err());
    assert!(direct(root, entry, 1, u32::MAX as usize).is_ok());
    assert!(
        !Whole::new(entry, 1, id(2), u32::MAX as u64 + 1, None)
            .unwrap()
            .fits_buffer()
    );
    assert!(direct(ContentRef::Block(id(2)), entry, 1, MAX_BLOCK + OVERHEAD + 1).is_err());
}
