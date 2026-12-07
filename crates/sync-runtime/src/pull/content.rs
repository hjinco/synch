use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Version {
    path: Option<String>,
    blob_id: Option<String>,
    hash: Option<String>,
    deleted: bool,
    revision: Option<u64>,
}

#[derive(Deserialize)]
pub(super) struct Stored {
    remote: Option<Version>,
    local: Option<Version>,
    dirty: bool,
}

impl Stored {
    pub(super) fn matches(
        &self,
        path: &str,
        revision: u64,
        blob_id: Option<&str>,
        hash: Option<&str>,
    ) -> bool {
        let (Some(remote), Some(local)) = (&self.remote, &self.local) else {
            return false;
        };
        !self.dirty
            && remote.revision == Some(revision)
            && blob_id.is_some_and(|s| !s.is_empty())
            && hash.is_some_and(|s| !s.is_empty())
            && [remote, local].iter().all(|v| {
                !v.deleted
                    && v.path.as_deref() == Some(path)
                    && v.blob_id.as_deref() == blob_id
                    && v.hash.as_deref() == hash
            })
    }
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Content {
    None,
    Reuse,
    Adopt,
    Download,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannedContent {
    pub index: usize,
    pub content: Content,
    pub cache_base: bool,
}
