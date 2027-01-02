//! Block transfers and retained history for v3 sessions. Neither an upload
//! receipt nor an installation advances a cursor.
mod acknowledge;
use acknowledge::Confirmation;
mod attempt;
mod batch;
mod dispatch;
mod download;
mod draft;
pub(crate) mod evidence;
pub mod history;
mod host;
mod legacy;
pub mod manifest;
mod metadata;
mod network;
mod ownership;
mod pricing;
mod queue;
mod receipt;
mod rescan;
mod restore;
mod retained;
mod revision;
mod run;
mod session;
mod settings;
mod stages;
mod state;
mod upload;

pub use crate::driver::status::InstallDeferral;
pub use host::{FileSource, FileTarget, Host, Network, Platform, Submission, SubmitError, Worker};
pub use legacy::{WholeStage, WholeUse, WholeWork};
pub use pricing::{snapshot_fits, upload_purpose};
pub use queue::Page;
pub use session::Session;
pub use settings::reapply_settings;
use sync_protocol::transport::v3::Remote;
use sync_resources::transfer::Direction;

use crate::{
    SessionStore,
    execution::{
        coordinator::{Coordinator, Resources},
        mutation::digest,
        publication::{BatchReply, ServerRejection},
    },
    session::Attachment,
};
use download::{Payload, Target};
use rescan::{Installation, Rescan};
pub(super) use run::{execute, pull_replica};
use state::{File, clean_tombstone, install_intent, installed, installed_file};
use sync_content::{
    ContentRef, Operation,
    crypto::Cipher,
    v3::{Block, FileDigest, Id, KeyVersion, Metadata, Revision},
};
use sync_platform::{Bytes, Crypto};
use sync_protocol::{
    realtime::{NegotiatedSession, SyncProtocol, V3Mutation},
    transport::v3::{self as http, Reply},
};
use sync_resources::memory::{
    ByteBudget, Charged, ContentReservation, Hold, Priority, Purpose, Stage as ResourceStage,
    StageQueue, Work,
};
use sync_rules as rules;
use sync_vault_io::{Expected, Writer};
use sync_vault_store::{
    self as store, BaseRow, Lookup, Op, PushWrite, RemoteRow, RevisionInfo, Row, StateInput,
    StateRow, Tables,
};

const SLOT: u64 = 36 * 1024 * 1024;

type WriterText<H> = <<H as FileTarget>::Writer as Writer>::Text;

/// An atomic writer can compare raw bytes or a strictly decoded original.
/// Keep the prepared text across the journal write to avoid a second decode.
pub enum Comparison<T> {
    Bytes,
    Text(T),
}
impl<T> Comparison<T> {
    fn expected<'a, B>(&'a self, bytes: &'a B) -> Expected<'a, B, T> {
        match self {
            Self::Bytes => Expected::Bytes(bytes),
            Self::Text(text) => Expected::Text(text),
        }
    }
}

/// A transfer observed a different local edit or owner than the one it
/// admitted. Callers must still decide whether the operation can retry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TransferChange {
    UploadSource,
    ReusedBlock,
    UploadEdit,
    UploadPlan,
    ReplacementPlan,
    ReplacementPull,
    LocalMetadata,
    RenameSource,
    PathOwner,
    Destination,
    RemoteEdit,
    Authorization,
}

impl TransferChange {
    pub fn message(self) -> &'static str {
        match self {
            Self::UploadSource => sync_content::crypto::UPLOAD_SOURCE_CHANGED,
            Self::ReusedBlock => "Reused block changed during upload",
            Self::UploadEdit => "Upload edit changed",
            Self::UploadPlan => "Upload edit changed before planning",
            Self::ReplacementPlan => "Replacement changed before planning",
            Self::ReplacementPull => "Replacement changed before pull",
            Self::LocalMetadata => "Local metadata edit changed",
            Self::RenameSource => "Rename source reappeared",
            Self::PathOwner => "Block path ownership changed",
            Self::Destination => "Changed block destination",
            Self::RemoteEdit => "Remote edit snapshot changed",
            Self::Authorization => "Queued edit changed during authorization",
        }
    }
}

type Grant<H> = ContentReservation<<H as Platform>::Bytes, <H as Platform>::Error>;

struct Blocks<'a, H: Host, T> {
    batches: Option<std::rc::Rc<batch::Batches<H>>>,
    grant: Option<Grant<H>>,
    note_queued: Option<f64>,
    generation: Option<u64>,
    pipeline: Option<sync_resources::memory::Pipeline<'a, H::Bytes, H::Error>>,
    host: H,
    vault: Id,
    version: KeyVersion,
    tables: &'a T,
    rejections: &'a dyn receipt::Rejections<H::Error>,
    coordinator: &'a Coordinator,
}

#[cfg(feature = "test-support")]
impl<H: Host, T> Blocks<'_, H, T> {
    fn planned_row(&self, entry: &str, command: impl crate::driver::trace::Project) {
        if let Ok(id) = entry.parse() {
            self.host.planned_file(
                crate::execution::observation::entry_id(id),
                command.project(),
            );
        }
    }
}

impl<S: crate::execution::selection::PullStore> Attachment<S> {
    fn blocks<H: Host<Error = S::Error>>(
        &self,
        host: H,
        vault: Id,
    ) -> Blocks<'_, H, impl Tables<Error: Into<S::Error>>> {
        Blocks {
            batches: None,
            grant: None,
            note_queued: None,
            generation: host.stages().and_then(StageQueue::generation),
            pipeline: None,
            host,
            vault,
            version: crate::VAULT_KEY_VERSION,
            tables: self.store.tables(),
            rejections: &self.store,
            coordinator: &self.state,
        }
    }
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    fn grant(&self) -> Result<&Grant<H>, H::Error> {
        self.grant
            .as_ref()
            .ok_or_else(|| H::invalid("Missing block reservation"))
    }

    fn check(&self, path: &str, direction: Direction) -> Result<(), H::Error> {
        if !rules::portable(path) || rules::normalize(path) != path {
            return Err(H::invalid("Invalid block path"));
        }
        self.check_session(path, direction)
    }

    fn check_session(&self, path: &str, direction: Direction) -> Result<(), H::Error> {
        sync_vault_io::writable(self.host.writer(), path)?;
        self.check_generation()?;
        if self.host.session(path, direction)?.protocol != SyncProtocol::V3 {
            return Err(H::invalid("Expected v3 block session"));
        }
        Ok(())
    }

    async fn admit(&self, path: &str, direction: Direction) -> Result<(), H::Error> {
        self.check(path, direction)?;
        if self.host.exclusion(path).await?.excluded() {
            return Err(H::invalid("Excluded block path"));
        }
        // The borrowed spelling cannot change during the exclusion check.
        // The session, generation and writer permissions can.
        self.check_session(path, direction)
    }
}

#[cfg(test)]
pub(crate) mod tests;
