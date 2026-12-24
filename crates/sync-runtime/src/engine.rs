//! The durable representation of a vault is the indexed entry store. Read
//! one observation at a time. Keep the complete row for conditional writes,
//! including fields the core cannot interpret (keys, roots and receipts).
//! In particular, never round-trip a projected File back into a store row.
use crate::mutation::parse_digest;
use sha2::{Digest as _, Sha256};
use sync_content::v3::Id;
use sync_core::{Action, Digest, Entry, EntryId, File, Head, Mutation, PathId, Policy};
use sync_vault_store::RemoteRow;

mod incoming;
mod journal;
pub(crate) use incoming::{installation, receive};
pub(crate) use journal::{
    Publication, commit_proof, direct_successor, matches_echo, metadata_only, outgoing,
    possible_echo, publication,
};

pub(crate) fn entry_id(id: Id) -> EntryId {
    EntryId(u128::from_be_bytes(id.bytes()))
}

pub(crate) fn mutation(id: Id) -> Mutation {
    Mutation(u128::from_be_bytes(id.bytes()))
}

// Use the authenticated spelling. A case-only move is still a change of
// name. Aliases and ancestors are reserved separately by the path index.
// A handle never authorizes a filesystem operation or replaces its path.
fn path_id(path: &str) -> PathId {
    let digest = Sha256::digest(path.as_bytes());
    PathId(u128::from_be_bytes(digest[..16].try_into().unwrap()))
}

fn file(path: &str, hash: &str) -> Result<File, &'static str> {
    Ok(File {
        path: path_id(path),
        digest: Digest(parse_digest(hash)?),
    })
}

fn remote_head(row: &RemoteRow) -> Result<Head, &'static str> {
    let content = if row.deleted {
        None
    } else {
        Some(file(
            row.path.as_deref().ok_or("Missing revision path")?,
            row.hash
                .as_deref()
                .ok_or("Missing verified revision digest")?,
        )?)
    };
    Ok(Head {
        revision: row.revision,
        content,
    })
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum FollowUp {
    Settled,
    Edit,
    Create,
}

// The host has already verified installation or an authenticated receipt.
// Reconcile a concurrent save against that accepted head, not the old
// base. The host writes the base and any fresh draft in the same CAS.
pub(crate) fn after_install(
    id: Id,
    row: &RemoteRow,
    digest: [u8; 32],
) -> Result<FollowUp, &'static str> {
    if row.entry_id.parse::<Id>()? != id || row.revision == 0 {
        return Err("Mismatched installed revision");
    }
    let path = row.path.as_deref().ok_or("Missing revision path")?;
    let head = remote_head(row)?;
    let current = File {
        path: head.content.map_or_else(|| path_id(path), |f| f.path),
        digest: Digest(digest),
    };
    let next = Entry::reconcile(entry_id(id), head, Some(current), head, Policy::default())
        .map_err(|_| "Invalid installed revision")?;
    match next.checkpoint().attempt {
        None => Ok(FollowUp::Settled),
        Some(Action::Seal(_)) => Ok(FollowUp::Edit),
        Some(Action::Recreate(_)) => Ok(FollowUp::Create),
        _ => Err("Unexpected post-install action"),
    }
}

#[cfg(test)]
mod tests;
