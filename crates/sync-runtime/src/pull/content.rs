use super::{Download, Plan, PullService, ReadStore, model::RevisionContent};
use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Content {
    None,
    Reuse,
    Adopt,
    Download,
}

impl<I: ReadStore> PullService<'_, I> {
    pub(super) async fn select_content(&self, plans: &mut [Plan]) -> Result<(), I::Error> {
        for plan in plans {
            if !self.options.read_only {
                plan.stored = self.io.stored(plan.item.id()).await?;
            }
            plan.content = plan.content_for(self.options.read_only);
        }
        Ok(())
    }
}

impl Plan {
    pub(super) fn download(&self) -> Result<Download<'_>, &'static str> {
        Ok(Download {
            state: &self.item.state,
            final_path: self.path().ok_or("Missing path for pull content")?,
            hash: self
                .item
                .metadata
                .hash
                .as_deref()
                .ok_or("Missing pull hash")?,
            existing: self.existing.as_ref(),
            cache_base: self.cache_base(),
            content: self.content,
        })
    }

    pub(super) fn cache_base(&self) -> bool {
        matches!(self.content, Content::Adopt | Content::Download)
            && self.path().is_some_and(crate::rules::auto_merge)
    }

    pub(super) fn content_for(&self, read_only: bool) -> Content {
        let Some(path) = self.path() else {
            return Content::None;
        };
        if read_only {
            return Content::Download;
        }
        if let Some(adopted) = self.placement.adopted() {
            return if self.removal().is_none()
                && adopted.hash_matches
                && adopted.entry.path.as_deref() == Some(path)
            {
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
        let Ok(RevisionContent::Present(identity)) = self.item.revision_content() else {
            return Content::Download;
        };
        if path == self.item.metadata.path
            && stored.dirty.is_none()
            && remote.revision == Some(state.revision)
            && [remote, local]
                .iter()
                .all(|v| v.path.as_deref() == Some(path) && v.identity() == Some(identity))
        {
            Content::Reuse
        } else {
            Content::Download
        }
    }
}
