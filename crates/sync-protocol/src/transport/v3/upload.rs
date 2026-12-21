use super::{Id, Request, Result, page_query};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fmt::Write;
use sync_content::v3::{
    Digest, MAX_BLOCK, MAX_INDEX_CIPHER, MAX_INLINE, MAX_PAGES, OVERHEAD, PAGE_SIZE,
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MemberKind {
    Block,
    Page,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Intent {
    New,
    Reuse,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Child {
    pub blob_id: Id,
    pub kind: MemberKind,
    pub size_bytes: usize,
    pub intent: Intent,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_members: Option<usize>,
}

impl Child {
    fn valid(&self) -> bool {
        match self.kind {
            MemberKind::Block => {
                self.page_members.is_none()
                    && (OVERHEAD + 1..=MAX_BLOCK + OVERHEAD).contains(&self.size_bytes)
            }
            MemberKind::Page => {
                (OVERHEAD + 1..=MAX_INDEX_CIPHER).contains(&self.size_bytes)
                    && match self.intent {
                        Intent::New => self
                            .page_members
                            .is_some_and(|n| (1..=PAGE_SIZE).contains(&n)),
                        Intent::Reuse => self.page_members.is_none(),
                    }
            }
        }
    }
}

pub enum Root {
    Block(Digest),
    ReuseBlock,
    Manifest { kind: MemberKind, distinct: usize },
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub enum ObjectKind {
    Block { page: Option<Id> },
    Page,
    Manifest,
}

#[derive(Clone, Copy)]
pub struct Upload {
    pub transfer: Id,
    pub root: Id,
}

impl Request {
    fn ciphertext(&mut self, bytes: usize, checksum: Digest) {
        let mut hex = String::with_capacity(64);
        for b in checksum {
            write!(hex, "{b:02x}").unwrap();
        }
        self.headers.insert("x-synch-cipher-sha256", hex);
        self.headers
            .insert("content-type", "application/octet-stream".into());
        self.upload = Some(bytes);
        self.accepts_pending = true;
    }
}

impl Upload {
    fn path(self) -> String {
        Self::transfer_path(self.transfer)
    }

    fn transfer_path(transfer: Id) -> String {
        format!("transfers/{transfer}")
    }

    pub fn begin(
        self,
        entry: Id,
        mutation: Id,
        base: u64,
        bytes: usize,
        root: Root,
    ) -> Result<Request> {
        if base >= sync_platform::MAX_SAFE_INTEGER {
            return Err("Invalid upload base revision");
        }
        let mut request = Request::new("PUT", self.path());
        let (kind, count) = match root {
            Root::Block(_) | Root::ReuseBlock => {
                if !(OVERHEAD..=MAX_BLOCK + OVERHEAD).contains(&bytes) {
                    return Err("Invalid block size");
                }
                if let Root::Block(checksum) = root {
                    request.ciphertext(bytes, checksum);
                }
                ("block", 0)
            }
            Root::Manifest { kind, distinct } => {
                let (member, max) = match kind {
                    MemberKind::Block => ("block", MAX_INLINE),
                    MemberKind::Page => ("page", MAX_PAGES),
                };
                if !(1..=max).contains(&distinct)
                    || !(OVERHEAD + 1..=MAX_INDEX_CIPHER).contains(&bytes)
                {
                    return Err("Invalid manifest plan");
                }
                request.headers.insert("x-synch-member-kind", member.into());
                ("manifest", distinct)
            }
        };
        request.headers.extend([
            ("x-synch-entry-id", entry.to_string()),
            ("x-synch-mutation-id", mutation.to_string()),
            ("x-synch-base-revision", base.to_string()),
            ("x-synch-root-kind", kind.into()),
            ("x-synch-root-id", self.root.to_string()),
            ("x-synch-cipher-bytes", bytes.to_string()),
            ("x-synch-expected-members", count.to_string()),
            (
                "x-synch-reuse-root",
                matches!(root, Root::ReuseBlock).to_string(),
            ),
        ]);
        Ok(request)
    }

    pub fn status(self, parent: Option<Id>, after: Option<&str>) -> Result<Request> {
        let mut path = self.path();
        page_query(&mut path, self.transfer, self.root, parent, after)?;
        Ok(Request::new("GET", path))
    }

    pub fn declare(self, parent: Id, batch: usize, children: &[Child]) -> Result<Request> {
        if !(1..=256).contains(&children.len())
            || batch >= PAGE_SIZE.div_ceil(256)
            || children.iter().any(|c| {
                !c.valid()
                    || c.blob_id == parent
                    || c.blob_id == self.root
                    || c.kind != children[0].kind
                    || (parent != self.root && c.kind != MemberKind::Block)
            })
            || children.windows(2).any(|w| w[0].blob_id >= w[1].blob_id)
        {
            return Err("Invalid member declaration");
        }
        Ok(
            Request::new("PUT", format!("{}/members/{parent}/{batch}", self.path()))
                .json(json!({"children":children})),
        )
    }

    pub fn put(self, id: Id, kind: ObjectKind, bytes: usize, checksum: Digest) -> Result<Request> {
        let mut path = format!("{}/objects/{id}", self.path());
        let (name, limit) = match kind {
            ObjectKind::Block { page } if id != self.root => {
                if let Some(page) = page {
                    if page == self.root || page == id {
                        return Err("Invalid block parent");
                    }
                    path.push_str(&format!("?pageId={page}"));
                }
                ("block", MAX_BLOCK + OVERHEAD)
            }
            ObjectKind::Page if id != self.root => ("page", MAX_INDEX_CIPHER),
            ObjectKind::Manifest if id == self.root => ("manifest", MAX_INDEX_CIPHER),
            _ => return Err("Invalid upload object"),
        };
        if !(OVERHEAD + 1..=limit).contains(&bytes) {
            return Err("Invalid child size");
        }
        let mut request = Request::new("PUT", path);
        request.headers.insert("x-synch-object-kind", name.into());
        request
            .headers
            .insert("x-synch-cipher-bytes", bytes.to_string());
        request.ciphertext(bytes, checksum);
        Ok(request)
    }

    pub fn seal(self) -> Request {
        Request::new("POST", format!("{}/seal", self.path()))
    }
    pub fn renew(self) -> Request {
        Request::new("POST", format!("{}/renew", self.path()))
    }
    pub fn cancel(self) -> Request {
        Self::cancel_transfer(self.transfer)
    }
    pub fn cancel_transfer(transfer: Id) -> Request {
        Request::new("DELETE", Self::transfer_path(transfer))
    }
}
