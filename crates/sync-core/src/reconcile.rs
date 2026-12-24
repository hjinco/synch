//! Compare names and contents independently. A path is a canonical host
//! binding, never evidence of identity by itself.
use crate::{File, Head, Policy, Pull};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(crate) enum Decision {
    Align,
    Publish,
    Recreate(File),
    Move(File),
    Remove,
    Download,
    Merge,
    Conflict,
}

impl Pull {
    /// An offline rename follows a remote edit. A competing remote rename
    /// selects the remote spelling. Conflict copies keep the remote target.
    pub(crate) fn destination(self, base: Head) -> Option<File> {
        let mut file = self.target.content?;
        if let (Some(original), Some(local)) = (base.content, self.expected)
            && original.path == file.path
        {
            file.path = local.path;
        }
        Some(file)
    }
}

pub(crate) fn decide(base: Head, local: Option<File>, remote: Head, policy: Policy) -> Decision {
    // A file created after a tombstone is a different identity, even
    // when the remote restored identical bytes before we could assign it.
    if base.deleted()
        && let Some(file) = local
    {
        return Decision::Recreate(file);
    }
    if local == remote.content {
        return Decision::Align;
    }
    if remote == base {
        return Decision::Publish;
    }
    let Some(local) = local else {
        // A remote change supersedes a pending local removal.
        return Decision::Download;
    };
    let Some(incoming) = remote.content else {
        return if base.content == Some(local) {
            Decision::Remove
        } else {
            Decision::Conflict
        };
    };
    let Some(original) = base.content else {
        return Decision::Conflict;
    };
    let local_edit = local.digest != original.digest;
    let remote_edit = incoming.digest != original.digest;
    if local.digest == incoming.digest || !remote_edit {
        if incoming.path == original.path || incoming.path == local.path {
            return Decision::Publish;
        }
        return Decision::Move(File {
            path: incoming.path,
            ..local
        });
    }
    if !local_edit {
        return Decision::Download;
    }
    if policy.merge_text {
        Decision::Merge
    } else {
        Decision::Conflict
    }
}
