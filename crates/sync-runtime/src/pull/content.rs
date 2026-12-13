use super::{Download, Plan};
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Content {
    None,
    Reuse,
    Adopt,
    Download,
}

impl Plan {
    pub(super) fn download(&self) -> Result<Download<'_>, &'static str> {
        Ok(Download {
            state: &self.item.state,
            final_path: self
                .path
                .as_deref()
                .ok_or("Missing path for pull content")?,
            hash: self
                .item
                .metadata
                .hash
                .as_deref()
                .ok_or("Missing pull hash")?,
            existing: self.existing.as_ref(),
            cache_base: self.cache_base,
            content: self.content,
        })
    }

    pub(super) fn content(&self, read_only: bool, remove: bool) -> Content {
        let Some(path) = self.path.as_deref() else {
            return Content::None;
        };
        if read_only {
            return Content::Download;
        }
        if let Some(adopted) = &self.adopted {
            return if !remove && adopted.hash_matches && adopted.entry.path == self.path {
                Content::Adopt
            } else {
                Content::Download
            };
        }
        let Some(stored) = &self.stored else {
            return Content::Download;
        };
        let (Some(remote), Some(local)) = (&stored.remote, &stored.local) else {
            return Content::Download;
        };
        let state = &self.item.state;
        if path == self.item.metadata.path
            && stored.dirty.is_none()
            && remote.revision == Some(state.revision)
            && [remote, local].iter().all(|v| {
                !v.deleted
                    && v.path.as_deref() == Some(path)
                    && v.blob_id == state.blob_id
                    && v.hash == self.item.metadata.hash
            })
        {
            Content::Reuse
        } else {
            Content::Download
        }
    }
}
