//! The index is allowed to know less than an Observation. In particular a
//! released name, a notification and a whole-file root without a plaintext
//! digest must never turn into a tombstone when opening an existing vault.
use crate::{
    Digest, Error, File, Head, Mutation, Observation, PathId, Policy, Resolution,
    publication::{Phase, Proof, Work},
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Image {
    Deleted,
    File(File),
    /// A historical whole-file revision. Staging can supply the missing hash.
    Whole(PathId),
    /// For example a released remote name or a live local file awaiting hash.
    Unverified {
        path: Option<PathId>,
        digest: Option<Digest>,
    },
}

impl Image {
    fn verified(self) -> Result<Option<File>, Error> {
        match self {
            Self::Deleted => Ok(None),
            Self::File(f) => Ok(Some(f)),
            Self::Whole(_) | Self::Unverified { .. } => Err(Error::Invariant),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Revision {
    pub revision: u64,
    pub image: Image,
}

impl Revision {
    fn head(self) -> Result<Head, Error> {
        let head = Head {
            revision: self.revision,
            content: self.image.verified()?,
        };
        if self.revision == 0 {
            return Err(Error::InvalidRevision);
        }
        head.validate()?;
        Ok(head)
    }
}

/// A missing base is a new identity. A missing local or remote observation
/// says nothing about whether the corresponding file exists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct View {
    pub base: Option<Revision>,
    pub local: Option<Image>,
    pub remote: Option<Revision>,
    pub same_root: bool,
}

impl View {
    /// Only verified inputs may seed a fresh Planner. The caller must also
    /// check the publication fence, which is independent of the three views.
    pub fn observation(self, policy: Policy) -> Result<Observation, Error> {
        let base = self
            .base
            .map(Revision::head)
            .transpose()?
            .unwrap_or(Head::NEW);
        let remote = self.remote.ok_or(Error::Invariant)?.head()?;
        let observation = Observation {
            base,
            local: self.local.ok_or(Error::Invariant)?.verified()?,
            remote,
            policy,
            same_root: self.same_root,
        };
        observation.validate()?;
        Ok(observation)
    }

    /// Compare a successor, including upgraded roots with incomplete hashes.
    /// Neither missing digest is evidence for a rename or a merge base.
    pub fn compare(self, policy: Policy) -> Result<Resolution, Error> {
        let base = self.base.ok_or(Error::InvalidRevision)?;
        let remote = self.remote.ok_or(Error::Invariant)?;
        if base.revision == 0
            || remote.revision <= base.revision
            || remote.revision > crate::MAX_REVISION
        {
            return Err(Error::InvalidRevision);
        }
        let local = self.local.ok_or(Error::Invariant)?.verified()?;
        match (base.image, remote.image) {
            (Image::File(f), Image::Whole(_)) => {
                Ok(crate::without_remote_digest(Some(f.digest), local, policy))
            }
            (Image::Whole(_), Image::Whole(_)) => {
                Ok(crate::without_remote_digest(None, local, policy))
            }
            (Image::Whole(path), _) => Ok(crate::without_base_digest(
                path,
                local,
                remote.image.verified()?,
            )),
            _ => Ok(self.observation(policy)?.decision()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Publication<'a> {
    // Legacy operation IDs are opaque. Keep unsent and post-dispatch deletion
    // evidence even when reconnecting to a server that now supports blocks.
    Legacy {
        operation: &'a str,
        queued: bool,
        deleted_after: bool,
    },
    Block {
        operation: Mutation,
        phase: Phase,
    },
}

/// A bound request is still not a write authorization. The host keeps the
/// envelope and the CAS preimage and authenticates them at execution time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Pending<'a> {
    pub publication: Publication<'a>,
    pub blocked: bool,
    pub displaced: bool,
    pub matches_source: bool,
    pub proof: Proof,
}

impl Pending<'_> {
    pub fn outgoing(self) -> Result<Work, Error> {
        let Publication::Block { operation, phase } = self.publication else {
            return Err(Error::Invariant);
        };
        if self.blocked || self.displaced || !self.matches_source {
            return Err(Error::Invariant);
        }
        Ok(phase.plan(operation, self.proof))
    }
}
