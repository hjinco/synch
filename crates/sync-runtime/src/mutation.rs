//! Prepare offline edits and apply the session's queue policy.
use crate::Operation;
pub use sync_content::{Context, Metadata};
use sync_vault_store::{Dirty, EditPolicy, Op, Pending, RevisionInfo, Row, Stat, Update};

pub(crate) fn receipt_valid(created_at: f64, now: f64) -> bool {
    (0.0..86_400_000.).contains(&(now - created_at))
}

pub(crate) fn digest(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(64);
    for &b in bytes {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 15) as usize] as char);
    }
    hex
}

pub(crate) fn parse_digest(hash: &str) -> Result<[u8; 32], &'static str> {
    const INVALID: &str = "Invalid SHA-256 digest";
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INVALID);
    }
    let mut sha256 = [0; 32];
    for (i, b) in sha256.iter_mut().enumerate() {
        *b = u8::from_str_radix(&hash[2 * i..2 * i + 2], 16).map_err(|_| INVALID)?;
    }
    Ok(sha256)
}

/// Only this runtime knows whether fresh v2 edits need unsent markers.
pub(crate) fn reconcile(updates: impl IntoIterator<Item = Update>) -> Op {
    Op::reconcile(
        updates,
        EditPolicy {
            track_v2: crate::realtime::SyncProtocol::in_grace(),
            key_version: crate::VAULT_KEY_VERSION,
        },
    )
}

#[allow(async_fn_in_trait)]
pub trait Writer {
    /// A new identity has no installed base to indicate its protocol.
    /// Before negotiation keep it portable if v2 is still supported.
    fn local_protocol(&self) -> Option<crate::realtime::SyncProtocol> {
        Some(crate::realtime::SyncProtocol::V2)
    }
    type Error;
    fn invalid(message: &str) -> Self::Error;
    fn uuid(&self) -> Result<String, Self::Error>;
    fn now(&self) -> f64;
    async fn seal_draft(
        &self,
        _revision: sync_content::v3::Revision,
        _metadata: &sync_content::v3::Metadata,
    ) -> Result<String, Self::Error> {
        Err(Self::invalid("V3 local drafts unavailable"))
    }
    async fn encrypt(
        &self,
        path: &str,
        hash: Option<&str>,
        context: Context<'_>,
    ) -> Result<String, Self::Error>;
}

pub enum Edit<'a> {
    Delete,
    Upsert {
        local_path: &'a str,
        hash: &'a str,
        previous: Option<&'a Row>,
        stat: Option<Stat>,
    },
}

pub struct Prepared {
    pub local: Row,
    pub dirty: Dirty,
    require_base_blob: Option<bool>,
}

impl From<Prepared> for Update {
    fn from(edit: Prepared) -> Self {
        Self {
            entry_id: edit.local.entry_id.clone(),
            local: Some(edit.local),
            dirty: Some(edit.dirty),
            require_base_blob: edit.require_base_blob,
            ..Default::default()
        }
    }
}

mod draft;
pub(crate) use draft::Draft;
mod v2;
pub(crate) use v2::ContentPlan;

/// The edit observed under the entry lock. Its physical spelling may differ
/// from the path authenticated for the remote revision. No network session
/// or server-side publication is needed to record an offline edit.
pub struct EditIntent<'a> {
    pub entry_id: &'a str,
    pub remote_path: &'a str,
    pub base: Option<&'a Row>,
    pub edit: Edit<'a>,
}

impl EditIntent<'_> {
    pub async fn prepare<W: Writer>(
        self,
        io: &W,
        require_base_blob: Option<bool>,
    ) -> Result<Prepared, W::Error> {
        let base = self.base;
        let revision = base.and_then(|r| r.revision).unwrap_or(0);
        // An unsent create has a v3 local row but no remote base.
        let previous = match &self.edit {
            Edit::Upsert { previous, .. } => *previous,
            Edit::Delete => None,
        };
        let origin = base.or(previous);
        let (mutation_id, pending) = if origin.is_some_and(|r| r.v3.is_some())
            || origin.is_none() && io.local_protocol() == Some(crate::realtime::SyncProtocol::V3)
        {
            let pending = self.draft(io, origin, revision).await?;
            (io.uuid()?, pending)
        } else {
            let content = v2::plan(io, &self)?;
            (
                io.uuid()?,
                content
                    .seal(io, self.entry_id, self.remote_path, revision)
                    .await?,
            )
        };
        let now = io.now();
        let (local_path, stat) = match self.edit {
            Edit::Delete => (None, None),
            Edit::Upsert {
                local_path, stat, ..
            } => (Some(local_path.to_owned()), stat),
        };
        let local = local_row(&pending, local_path, now, stat);
        let dirty = Dirty {
            pending,
            mutation_id,
            created_at: now,
            base_v3: base.and_then(|r| r.v3.clone()),
            base_blob_id: base.and_then(|r| r.blob_id.clone()),
            base_hash: base.and_then(|r| r.hash.clone()),
            blocked: None,
        };
        Ok(Prepared {
            local,
            dirty,
            require_base_blob,
        })
    }
}

pub(crate) fn local_row(
    pending: &Pending,
    path: Option<String>,
    now: f64,
    stat: Option<Stat>,
) -> Row {
    Row {
        entry_id: pending.entry_id.clone(),
        path,
        revision: None,
        deleted: pending.op == Operation::Delete,
        v3: pending.v3.clone(),
        blob_id: pending.blob_id.clone(),
        hash: pending.hash.clone(),
        updated_at: now,
        local_mtime: stat.map(|s| s.mtime),
        local_size: stat.map(|s| s.size),
    }
}

#[cfg(test)]
mod tests;
