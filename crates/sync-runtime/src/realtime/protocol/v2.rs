//! Mutation contracts for servers accepting the legacy blobId schema.
use super::{Contract, Input::*, spec};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum V2Request {
    Restore,
    RestoreMany,
    CommitMany,
}

impl V2Request {
    pub(super) fn contract(self) -> Contract {
        use V2Request::*;
        match self {
            Restore => spec(
                "restore_entry_version",
                Fields(&[
                    "entryId",
                    "versionId",
                    "baseRevision",
                    "op",
                    "blobId",
                    "encryptedMetadata",
                ]),
                "entry_version_restored",
                "restore entry version",
                &[
                    "entryId",
                    "restoredFromVersionId",
                    "restoredFromRevision",
                    "cursor",
                    "revision",
                ],
            ),
            RestoreMany => spec(
                "restore_entry_versions",
                Wrap("restores"),
                "entry_versions_restored",
                "restore entry versions",
                &["cursor", "results"],
            ),
            CommitMany => spec(
                "commit_mutations",
                Wrap("mutations"),
                "commit_mutations_committed",
                "commit batch",
                &["cursor", "results"],
            ),
        }
    }
}
