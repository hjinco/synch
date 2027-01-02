/// Stable vault identity. Neither this nor a mutation ID is a scheduler counter.
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct EntryId(pub u128);

/// A host-generated, durable handle to the exact sealed request, including its
/// mutation ID, encrypted metadata, receipt lifetime and any transfer proof.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Mutation(pub u128);

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Digest(pub [u8; 32]);

/// Stable key for a canonical path, including host-specific alias handling.
/// The adapter maps it to the exact authenticated spelling.
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct PathId(pub u128);

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct File {
    pub path: PathId,
    pub digest: Digest,
}

/// A verified file and its stable identity in a single namespace.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Binding {
    pub id: EntryId,
    pub file: File,
}

/// The revision space must round-trip through JS.
pub const MAX_REVISION: u64 = (1 << 53) - 1;

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Head {
    pub revision: u64,
    pub content: Option<File>,
}

impl Head {
    pub const NEW: Self = Self {
        revision: 0,
        content: None,
    };

    pub fn deleted(self) -> bool {
        self.revision != 0 && self.content.is_none()
    }

    pub(crate) fn validate(self) -> Result<(), Error> {
        if self.revision > MAX_REVISION || self.revision == 0 && self.content.is_some() {
            return Err(Error::InvalidRevision);
        }
        Ok(())
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Local<F = File> {
    /// A notification invalidates previous bytes. It does not prove absence.
    Unverified,
    Verified(Option<F>),
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Draft {
    pub generation: u64,
    pub local: Local,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Edit {
    pub generation: u64,
    pub base: Head,
    pub content: Option<File>,
}

impl Edit {
    pub fn metadata_only(self) -> bool {
        match (self.base.content, self.content) {
            (_, None) => true,
            (Some(old), Some(new)) => old.digest == new.digest,
            (None, Some(_)) => false,
        }
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Proposal {
    pub edit: Edit,
    pub mutation: Mutation,
}

/// The host enables text merging only for supported files and writers.
#[derive(Debug, Copy, Clone, Default, PartialEq, Eq)]
pub struct Policy {
    pub merge_text: bool,
    pub conflict: ConflictPolicy,
}

#[derive(Debug, Copy, Clone, Default, PartialEq, Eq)]
pub enum ConflictPolicy {
    #[default]
    Copy,
    PreferRemote,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Pull {
    pub expected: Option<File>,
    pub target: Head,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Method {
    Replace,
    Move,
    Remove,
    /// Vacate a published name without accepting a different identity's head.
    Relocate,
    Merged,
    /// Preserve the displaced local edit before replacing it.
    Conflict(ConflictPolicy),
}

/// Stable across installation retries, even when the remote head changes.
/// Reuse a previous preservation only after checking the saved bytes again.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Preservation {
    pub entry: EntryId,
    pub base_revision: u64,
    pub source: File,
    pub policy: ConflictPolicy,
}

/// Compare the live source with pull.expected at the write boundary. The
/// journal key survives restarts and identifies any preserved conflict copy.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Install {
    pub journal: Token,
    pub base_revision: u64,
    pub pull: Pull,
    /// Evidence bound to this installation, even if a later head arrives.
    pub same_root: bool,
    pub output: Option<File>,
    pub method: Method,
    /// Independent local file at the old name. Recheck it but never write it.
    pub retained: Option<Binding>,
}

impl Install {
    pub fn preservation(self) -> Option<Preservation> {
        let Method::Conflict(policy) = self.method else {
            return None;
        };
        Some(Preservation {
            entry: self.journal.entry,
            base_revision: self.base_revision,
            source: self.pull.expected?,
            policy,
        })
    }
}

/// One delivery of an effect. New deliveries, including retries, have new
/// tokens. A retry of a commit must still use the original mutation.
#[derive(Debug, Copy, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub struct Token {
    pub entry: EntryId,
    pub sequence: u64,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Effect {
    pub token: Token,
    pub action: Action,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Action {
    Hash,
    /// Request a fresh identity for a file created after a tombstone. The
    /// old identity must never be reused by this operation.
    Recreate(File),
    /// Only seal bytes matching the requested digest, with fresh randomness.
    Seal(Edit),
    /// Stage ciphertext. This operation cannot publish a revision.
    Upload(Proposal),
    /// Check the actual disk again, even if the watcher reported nothing.
    Verify(Proposal),
    Commit(Proposal),
    /// Authenticate the receipt or safely replay the identical request.
    /// Expiry or a missing response alone cannot prove rejection.
    Resolve(Proposal),
    Download(Pull),
    /// Supply authenticated base, incoming bytes and the verified local edit.
    Merge {
        base: Head,
        pull: Pull,
    },
    Install(Install),
    /// Inspect durable evidence of the original conditional installation.
    RecoverInstall(Install),
}

impl Action {
    pub(crate) fn recovery(self) -> Option<Self> {
        match self {
            Self::Commit(p) | Self::Resolve(p) => Some(Self::Resolve(p)),
            Self::Install(i) | Self::RecoverInstall(i) => Some(Self::RecoverInstall(i)),
            _ => None,
        }
    }
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Outcome {
    Hashed(File),
    Allocated(EntryId),
    /// Authoritative absence, never inferred from an I/O failure.
    Missing,
    Downloaded(Digest),
    Merged(Digest),
    /// Overlap or unavailable history, with authenticated incoming bytes
    /// staged under this digest. Transient failures use Failed.
    Conflict(Digest),
    /// The output and required preservation are both durable.
    Installed(Token),
    /// Proof that the conditional write had no side effects.
    NotApplied,
    /// Only the conflict copy or trash record was saved. It is tracked
    /// independently under Install::preservation. The original was untouched.
    PreservedOnly(Token),
    Sealed(Mutation),
    Uploaded,
    /// The receipt must authenticate the exact submitted mutation.
    Accepted(Mutation),
    /// Definitive rejection with the authenticated, current server head.
    Rejected {
        mutation: Mutation,
        head: Head,
        /// Same continuity evidence as Event::Remote for this head.
        same_root: bool,
    },
    /// Includes ambiguous outcomes. Pause until explicitly retried.
    Failed,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Event {
    LocalChanged,
    /// Verified cross-namespace resolution for work that has NOT dispatched.
    Reroute(crate::namespace::Route),
    Remote {
        entry: EntryId,
        head: Head,
        /// The new head reuses the previously observed remote root. Supply
        /// false for a rewrite or if continuity cannot be demonstrated.
        same_root: bool,
    },
    Configure(Policy),
    Completed(Token, Outcome),
    Retry,
    Reopen,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub enum Error {
    InvalidRevision,
    WrongOutcome,
    Exhausted,
    Invariant,
}

/// Complete logical record for a host storage codec. The host authenticates
/// the record and material referenced by mutations before calling Entry::restore.
#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub struct Checkpoint {
    /// Reserve the last inspected path during follow-up verification, even
    /// after a deletion. It is not evidence of the current occupant's ID.
    pub last_path: Option<PathId>,
    pub id: EntryId,
    pub base: Head,
    pub remote: Head,
    /// Most recent change of the immutable root after the installed base.
    /// It rules out digest-only rename inference until the base catches up.
    pub changed_root: Option<u64>,
    pub local: Local,
    pub generation: u64,
    pub sequence: u64,
    pub attempt: Option<Action>,
    pub paused: bool,
    pub policy: Policy,
}
