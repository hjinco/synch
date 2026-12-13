use super::*;

const RESTORE: &str = "Restore results do not match the submitted entries.";
const CONFIRM: &str = "Restore confirmation does not match the requested version.";
const PURGE: &str = "Purge results do not match the submitted entries.";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Payload {
    entry_id: String,
    version_id: String,
    base_revision: u64,
    op: Operation,
    blob_id: Option<String>,
    encrypted_metadata: String,
}
pub(super) struct Prepared {
    payload: Payload,
    source_revision: u64,
}

#[cfg_attr(test, derive(Serialize))]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Confirmation {
    pub entry_id: String,
    pub restored_from_version_id: String,
    pub restored_from_revision: u64,
    pub revision: u64,
}
#[cfg_attr(test, derive(Serialize))]
#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Reply {
    Accepted(Confirmation),
    Rejected {
        entry_id: String,
        version_id: String,
        message: String,
    },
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
        payload: Payload {
            entry_id: entry.entry_id,
            version_id: version.version_id,
            base_revision: entry.revision,
            op: version.op,
            blob_id: version.blob_id,
            encrypted_metadata,
        },
    })
}

impl<E> History<E> {
    pub(super) async fn prepare_active<I: Prepare<Error = E>>(
        &self,
        io: &I,
        entry: Entry,
        version: Version,
    ) -> Result<Prepared, E> {
        if self.during(io.dirty(&entry.entry_id)).await? {
            return Err(I::invalid(
                "Sync local changes before restoring version history.",
            ));
        }
        self.during(prepare(io, entry, version)).await
    }
}

impl Prepared {
    fn verify(&self, reply: &Confirmation) -> Result<(), &'static str> {
        if reply.entry_id != self.payload.entry_id
            || reply.restored_from_version_id != self.payload.version_id
            || reply.restored_from_revision != self.source_revision
            || Some(reply.revision) != self.payload.base_revision.checked_add(1)
        {
            return Err(CONFIRM);
        }
        Ok(())
    }
}

impl<E> History<E> {
    async fn finish<I: Recovery<Error = E>>(
        &self,
        io: &I,
        confirmed: Result<usize, &'static str>,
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
        let reply = self
            .request(io, Request::Restore, &prepared.payload, |value| {
                Ok(I::decode(value).ok())
            })
            .await?;
        self.finish(
            io,
            reply
                .as_ref()
                .ok_or(CONFIRM)
                .and_then(|r| prepared.verify(r))
                .map(|()| 1),
        )
        .await
        .map(drop)
    }
}

fn confirmed(
    prepared: &[Prepared],
    replies: Option<Vec<Reply>>,
    failures: &mut Vec<Failure>,
) -> Result<usize, &'static str> {
    let replies = replies
        .filter(|r| r.len() == prepared.len())
        .ok_or(RESTORE)?;
    let mut count = 0;
    for (request, reply) in prepared.iter().zip(replies) {
        match reply {
            Reply::Accepted(reply) => {
                request.verify(&reply)?;
                count += 1;
            }
            Reply::Rejected {
                entry_id,
                version_id,
                message,
            } if entry_id == request.payload.entry_id
                && version_id == request.payload.version_id =>
            {
                failures.push(Failure { entry_id, message })
            }
            _ => return Err(RESTORE),
        }
    }
    Ok(count)
}

impl<E> History<E> {
    pub(super) async fn restore_deleted<I: Transport<Error = E> + Recovery>(
        &self,
        local: &impl Prepare<Error = E>,
        io: &I,
        entries: Vec<Entry>,
    ) -> Result<Restored, E> {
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
            let payloads: Vec<_> = prepared.iter().map(|p| &p.payload).collect();
            let replies = self.batch(io, Request::RestoreMany, &payloads).await?;
            self.finish(io, confirmed(&prepared, replies, &mut failures))
                .await?
        };
        Ok(Restored { restored, failures })
    }
}
