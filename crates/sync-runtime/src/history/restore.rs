mod v2;
#[cfg(test)]
pub(crate) use v2::{Confirmation, Reply};

use super::*;
use crate::realtime::SyncProtocol;

type ConfirmationResult = Result<usize, &'static str>;

const PURGE: &str = "Purge results do not match the submitted entries.";

// Local preparation is shared. Each protocol explicitly chooses wire fields.
pub(super) struct Prepared {
    entry_id: String,
    version_id: String,
    base_revision: u64,
    op: Operation,
    blob_id: Option<String>,
    encrypted_metadata: String,
    source_revision: u64,
}

#[cfg_attr(test, derive(Serialize))]
#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum PurgeReply {
    Accepted { entry_id: String },
    Rejected { entry_id: String, message: String },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    entry_id: String,
    message: String,
}
#[derive(Default, Serialize)]
pub struct Restored {
    pub restored: usize,
    pub failures: Vec<Failure>,
}
impl Restored {
    pub(crate) fn failed(&mut self, entry_id: String, message: impl Into<String>) {
        self.failures.push(Failure {
            entry_id,
            message: message.into(),
        });
    }
}

#[derive(Default, Serialize)]
pub struct Purged {
    pub purged: usize,
    pub failures: Vec<Failure>,
}

pub fn purged(entries: &[Entry], replies: Option<Vec<PurgeReply>>) -> Result<Purged, &'static str> {
    let replies = replies.filter(|r| r.len() == entries.len()).ok_or(PURGE)?;
    let mut result = Purged::default();
    for (entry, reply) in entries.iter().zip(replies) {
        match reply {
            PurgeReply::Accepted { entry_id } if entry_id == entry.entry_id => result.purged += 1,
            PurgeReply::Rejected { entry_id, message } if entry_id == entry.entry_id => {
                result.failures.push(Failure { entry_id, message })
            }
            _ => return Err(PURGE),
        }
    }
    Ok(result)
}

#[allow(async_fn_in_trait)]
pub trait Prepare: Errors {
    async fn dirty(&self, id: &str) -> Result<bool, Self::Error>;
    async fn reseal(
        &self,
        cipher: &str,
        source: Context<'_>,
        target: Context<'_>,
    ) -> Result<String, Self::Error>;
}

#[allow(async_fn_in_trait)]
pub trait Recovery: Errors {
    async fn pull(&self) -> Result<(), Self::Error>;
    fn sync_active(&self) -> bool;
    fn schedule_pull(&self);
    fn recovery_error(message: &str, error: Self::Error) -> Self::Error;
    fn message(error: Self::Error) -> String;
}

async fn prepare<I: Prepare>(io: &I, entry: Entry, version: Version) -> Result<Prepared, I::Error> {
    if entry.revision >= crate::MAX_SAFE_INTEGER {
        return Err(I::invalid(
            "The restored revision exceeds the supported range.",
        ));
    }
    let target = Context {
        revision: entry.revision + 1,
        ..version.context(&entry.entry_id)
    };
    let encrypted_metadata = io
        .reseal(
            &version.encrypted_metadata,
            version.context(&entry.entry_id),
            target,
        )
        .await?;
    Ok(Prepared {
        source_revision: version.source_revision,
        entry_id: entry.entry_id,
        version_id: version.version_id,
        base_revision: entry.revision,
        op: version.op,
        blob_id: version.blob_id,
        encrypted_metadata,
    })
}

impl<E> History<E> {
    pub(super) async fn require_clean<I: Prepare<Error = E>>(
        &self,
        io: &I,
        entry: &Entry,
    ) -> Result<(), E> {
        if self.during(io.dirty(&entry.entry_id)).await? {
            return Err(I::invalid(
                "Sync local changes before restoring version history.",
            ));
        }
        Ok(())
    }

    pub(super) async fn prepare_active<I: Prepare<Error = E>>(
        &self,
        io: &I,
        entry: Entry,
        version: Version,
    ) -> Result<Prepared, E> {
        self.require_clean(io, &entry).await?;
        self.during(prepare(io, entry, version)).await
    }

    async fn finish<I: Recovery<Error = E>>(
        &self,
        io: &I,
        confirmed: ConfirmationResult,
    ) -> Result<usize, E> {
        match confirmed {
            Ok(count) => {
                if count > 0 {
                    self.during(io.pull()).await?
                }
                Ok(count)
            }
            Err(message) => {
                // The server does not broadcast the change to the requesting socket.
                if io.sync_active() {
                    self.check()?;
                    // The scheduled pull may need the local queue held by this restore.
                    io.schedule_pull();
                } else if let Err(error) = self.during(io.pull()).await {
                    // An isolated socket closes when this operation returns.
                    return Err(I::recovery_error(message, error));
                }
                Err(I::invalid(message))
            }
        }
    }

    pub(super) async fn restore_active<I: Transport<Error = E> + Recovery>(
        &self,
        io: &I,
        prepared: Prepared,
    ) -> Result<(), E> {
        let confirmed = match io.protocol()? {
            SyncProtocol::V3 => {
                return Err(I::invalid(
                    "Cannot restore v3 history with a legacy request",
                ));
            }
            SyncProtocol::V2 => v2::restore(self, io, &prepared).await?,
        };
        self.finish(io, confirmed).await.map(drop)
    }

    pub(super) async fn restore_deleted<I: Transport<Error = E> + Recovery>(
        &self,
        local: &impl Prepare<Error = E>,
        io: &I,
        entries: Vec<Entry>,
    ) -> Result<Restored, E> {
        if io.protocol()? == SyncProtocol::V3 {
            return self.during(io.restore_deleted_v3(entries)).await;
        }
        let mut failures = vec![];
        let mut prepared = vec![];
        for entry in entries {
            let entry_id = entry.entry_id.clone();
            let message = if self.during(local.dirty(&entry_id)).await? {
                "Sync local changes before restoring this deleted file.".into()
            } else if let Some(version) = self.latest(io, &entry_id).await? {
                match prepare(local, entry, version).await {
                    Ok(request) => {
                        prepared.push(request);
                        continue;
                    }
                    Err(error) => I::message(error),
                }
            } else {
                "No restorable version exists for this deleted file.".into()
            };
            failures.push(Failure { entry_id, message });
        }
        let restored = if prepared.is_empty() {
            0
        } else {
            let confirmed = match io.protocol()? {
                SyncProtocol::V3 => {
                    return Err(I::invalid(
                        "Cannot restore v3 history with a legacy request",
                    ));
                }
                SyncProtocol::V2 => v2::restore_many(self, io, &prepared, &mut failures).await?,
            };
            self.finish(io, confirmed).await?
        };
        Ok(Restored { restored, failures })
    }
}
