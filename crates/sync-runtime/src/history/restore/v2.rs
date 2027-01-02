//! The wire allowlist and confirmation rules for the two v2 restore requests.
//! A transport failure and an unconfirmed write require different recovery.
use super::*;
use sync_protocol::realtime::V2Request;

const RESTORE: &str = "Restore results do not match the submitted entries.";
const CONFIRM: &str = "Restore confirmation does not match the requested version.";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Payload<'a> {
    entry_id: &'a str,
    version_id: &'a str,
    base_revision: u64,
    op: Operation,
    blob_id: Option<&'a str>,
    encrypted_metadata: &'a str,
}

impl<'a> From<&'a Prepared> for Payload<'a> {
    fn from(p: &'a Prepared) -> Self {
        Self {
            entry_id: &p.entry_id,
            version_id: &p.version_id,
            base_revision: p.base_revision,
            op: p.op,
            blob_id: p.blob_id.as_deref(),
            encrypted_metadata: &p.encrypted_metadata,
        }
    }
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

impl Prepared {
    fn verify(&self, reply: &Confirmation) -> Result<(), &'static str> {
        if reply.entry_id != self.entry_id
            || reply.restored_from_version_id != self.version_id
            || reply.restored_from_revision != self.source_revision
            || Some(reply.revision) != self.base_revision.checked_add(1)
        {
            return Err(CONFIRM);
        }
        Ok(())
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
            } if entry_id == request.entry_id && version_id == request.version_id => {
                failures.push(Failure { entry_id, message })
            }
            _ => return Err(RESTORE),
        }
    }
    Ok(count)
}

pub(super) async fn restore<I: Transport>(
    history: &History<I::Error>,
    io: &I,
    prepared: &Prepared,
) -> Result<ConfirmationResult, I::Error> {
    let reply = history
        .request(
            io,
            Request::V2(V2Request::Restore),
            &Payload::from(prepared),
            |value| Ok(I::decode(value).ok()),
        )
        .await?;
    Ok(reply
        .as_ref()
        .ok_or(CONFIRM)
        .and_then(|r| prepared.verify(r))
        .map(|()| 1))
}

pub(super) async fn restore_many<I: Transport>(
    history: &History<I::Error>,
    io: &I,
    prepared: &[Prepared],
    failures: &mut Vec<Failure>,
) -> Result<ConfirmationResult, I::Error> {
    let payloads: Vec<_> = prepared.iter().map(Payload::from).collect();
    let replies = history
        .batch(io, Request::V2(V2Request::RestoreMany), &payloads)
        .await?;
    Ok(confirmed(prepared, replies, failures))
}
