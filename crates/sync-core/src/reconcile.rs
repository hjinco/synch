//! Compare names and contents independently. A path is a canonical host
//! binding, never evidence of identity by itself.
use crate::{Digest, Error, File, Head, PathId, Policy, Pull};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Decision {
    Align,
    Publish,
    Recreate(File),
    Move(File),
    Remove,
    Download,
    Merge,
    Conflict,
}

/// A verified local observation and two authenticated heads of the same
/// entry. When available, stronger host evidence (e.g. a changed immutable
/// root) may rule out treating a revision as a metadata-only move.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Observation {
    pub base: Head,
    pub local: Option<File>,
    pub remote: Head,
    pub policy: Policy,
    /// The host verified reuse of the installed immutable descriptor.
    pub same_root: bool,
}

impl Observation {
    /// Inspect the reconciliation before pricing or staging any effects.
    /// A plan alone never authorizes a write to the filesystem.
    pub fn resolve(self) -> Result<Decision, Error> {
        self.validate()?;
        Ok(self.decision())
    }

    pub(crate) fn validate(self) -> Result<(), Error> {
        self.base.validate()?;
        self.remote.validate()?;
        if self.remote.revision < self.base.revision
            || self.remote.revision == self.base.revision && self.remote != self.base
        {
            return Err(Error::InvalidRevision);
        }
        Ok(())
    }

    pub(crate) fn decision(self) -> Decision {
        let plan = decide(self.base, self.local, self.remote, self.policy);
        // A different root with the old plaintext digest may hide a
        // remote rewrite. Carry only an edit over a proven rename.
        if self.remote.revision > self.base.revision
            && !self.same_root
            && matches!(plan, Decision::Publish | Decision::Move(_))
            && let (Some(source), Some(target)) = (self.local, self.remote.content)
            && source.digest != target.digest
        {
            return competing(self.policy);
        }
        plan
    }
}

impl crate::Checkpoint {
    pub(crate) fn decision(&self, local: Option<File>, remote: Head, policy: Policy) -> Decision {
        Observation {
            base: self.base,
            local,
            remote,
            policy,
            // A later spelling alone cannot prove reuse of an older root.
            same_root: self.changed_root.is_none(),
        }
        .decision()
    }
}

/// A historical live revision may have no plaintext digest until its
/// authenticated body is staged. Missing hashes never establish equality.
pub fn without_remote_digest(
    base: Option<Digest>,
    local: Option<File>,
    policy: Policy,
) -> Decision {
    match (base, local) {
        (_, None) => Decision::Download,
        (None, Some(_)) => Decision::Conflict,
        (Some(original), Some(source)) if original == source.digest => Decision::Download,
        _ => competing(policy),
    }
}

/// An upgraded live base can have an authenticated name but no digest.
/// Compare the verified sides to each other. No comparison with this
/// original can justify a merge, a removal of live bytes or a rebase.
pub fn without_base_digest(
    original: PathId,
    local: Option<File>,
    incoming: Option<File>,
) -> Decision {
    if local == incoming {
        return Decision::Align;
    }
    match (local, incoming) {
        (None, _) => Decision::Download,
        (Some(source), Some(target)) if source.digest == target.digest => {
            follow_name(original, source, target)
        }
        _ => Decision::Conflict,
    }
}

fn follow_name(original: PathId, local: File, incoming: File) -> Decision {
    if incoming.path == original || incoming.path == local.path {
        return Decision::Publish;
    }
    Decision::Move(File {
        path: incoming.path,
        ..local
    })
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

fn decide(base: Head, local: Option<File>, remote: Head, policy: Policy) -> Decision {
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
        return follow_name(original.path, local, incoming);
    }
    if !local_edit {
        return Decision::Download;
    }
    competing(policy)
}

fn competing(policy: Policy) -> Decision {
    if policy.merge_text {
        Decision::Merge
    } else {
        Decision::Conflict
    }
}
