use super::{Id, Request, Result, page_query};
use serde_json::json;
use sync_content::ContentRef;

pub(super) fn revision_number(revision: u64) -> Result<()> {
    (1..=sync_platform::MAX_SAFE_INTEGER)
        .contains(&revision)
        .then_some(())
        .ok_or("Invalid read revision")
}

pub(super) fn object_path(root: Id, entry: Id, revision: u64) -> String {
    format!("roots/{root}/objects/{root}?entryId={entry}&revision={revision}")
}

/// Whole-file and block roots have no device lease. The block limit applies
/// only to v3 blocks. A whole envelope must fit the admitted host buffer.
pub fn direct(
    reference: ContentRef<Id>,
    entry: Id,
    revision: u64,
    limit: usize,
) -> Result<Request> {
    revision_number(revision)?;
    match reference {
        ContentRef::WholeV2(root) => {
            super::Whole::new(entry, revision, root, limit as u64, None)?.buffered_request()
        }
        ContentRef::Block(root) => {
            Request::new("GET", object_path(root, entry, revision)).download(limit)
        }
        ContentRef::Manifest(_) => Err("Manifest requires a read lease"),
    }
}

#[derive(Clone, Copy)]
pub struct Read {
    pub root: Id,
    pub read: Id,
}

impl Read {
    fn lease(self) -> String {
        format!("roots/{}/reads/{}", self.root, self.read)
    }

    /// Reissue the same request to renew the lease.
    pub fn acquire(self, entry: Id, revision: u64) -> Result<Request> {
        revision_number(revision)?;
        Ok(Request::new("PUT", self.lease()).json(json!({"entryId": entry, "revision": revision})))
    }

    pub fn release(self) -> Request {
        Request::new("DELETE", self.lease())
    }

    pub fn members(self, parent: Option<Id>, after: Option<&str>) -> Result<Request> {
        let mut path = format!("roots/{}/members?readId={}", self.root, self.read);
        page_query(&mut path, self.root, self.root, parent, after)?;
        Ok(Request::new("GET", path))
    }

    pub fn object(self, id: Id, page: Option<Id>, limit: usize) -> Result<Request> {
        let mut path = format!("roots/{}/objects/{id}?readId={}", self.root, self.read);
        if let Some(page) = page {
            if id == self.root || page == self.root || page == id {
                return Err("Invalid block parent");
            }
            path.push_str(&format!("&pageId={page}"));
        }
        Request::new("GET", path).download(limit)
    }
}
