//! Price the entire change before acquiring path locks or preparing content.
use super::{Blocks, Change, Host, Payload, Plan, Purpose, SLOT, pricing, stages, upload_purpose};
use stages::OperationKind;
use sync_resources::transfer::Direction;
use sync_vault_store::{RemoteRow, StateRow, Tables};

pub(super) enum Admission {
    Defer,
    Rescan,
    Reserve {
        bytes: u64,
        purpose: Purpose,
        kind: OperationKind,
        limit: u64,
        can_verify_ack: bool,
    },
}

impl<H: Host, T: Tables<Error: Into<H::Error>>> Blocks<'_, H, T> {
    async fn source_size(&self, state: &StateRow, source: &str) -> Result<Option<u64>, H::Error> {
        let Some(local) = &state.local else {
            return Ok(None);
        };
        if let Some(size) = pricing::previous_length(local) {
            return Ok(Some(size));
        }
        self.admit(source, Direction::Download).await?;
        self.host.verification_size(source).await
    }

    pub(super) async fn price_change(
        &self,
        change: &Change<'_>,
        state: &StateRow,
        row: &RemoteRow,
    ) -> Result<Admission, H::Error> {
        if !change.can_publish(self, row) {
            return Ok(Admission::Defer);
        }
        let paths = &change.paths;
        let length = row.v3.as_ref().and_then(|v| v.length).unwrap_or(0);
        let verification = if matches!(change.plan, Plan::Acknowledge { .. }) {
            self.verification_cost(&paths.target, length)
        } else {
            None
        };
        if let Some((_, target)) = change.replacement() {
            let local = if change.conflict.is_some() || matches!(change.plan, Plan::ReplaceMoved) {
                let Some(size) = self.source_size(state, &paths.source).await? else {
                    return Ok(Admission::Defer);
                };
                size
            } else {
                0
            };
            // A replay may find either side of the publication on disk.
            let check = if change.may_have_published(state)
                && state
                    .remote
                    .as_ref()
                    .is_some_and(|r| r.revision == row.revision)
            {
                local.max(target.length())
            } else {
                local
            };
            let Some(cost) = self.replacement_cost(target, check) else {
                return Ok(Admission::Defer);
            };
            return Ok(Admission::Reserve {
                bytes: cost.bytes,
                purpose: cost.purpose,
                kind: OperationKind::Download {
                    manifest: matches!(target.payload, Payload::Manifest(_)),
                    snapshot: cost.snapshot,
                },
                limit: local,
                can_verify_ack: verification.is_some(),
            });
        }

        let (bytes, purpose, limit) = if matches!(change.plan, Plan::Acknowledge { .. }) {
            verification.map_or((SLOT, Purpose::Other, 0), |cost| {
                (
                    cost.bytes,
                    upload_purpose(&paths.target),
                    cost.verification_limit,
                )
            })
        } else {
            let Some(size) = self.source_size(state, &paths.source).await? else {
                return Ok(Admission::Defer);
            };
            if matches!(change.plan, Plan::Move) && !row.deleted && size != length {
                // A legacy source changed on disk before its watcher ran.
                return Ok(Admission::Rescan);
            }
            let Some(cost) = self.move_cost(size) else {
                return Ok(Admission::Defer);
            };
            (cost.bytes, Purpose::Other, cost.verification_limit)
        };
        Ok(Admission::Reserve {
            bytes,
            purpose,
            limit,
            kind: OperationKind::Metadata(Direction::Download),
            can_verify_ack: verification.is_some(),
        })
    }
}
