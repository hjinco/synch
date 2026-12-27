//! Only measured work can fire a fault. Capture the oracle before the
//! transfer and verify the resulting state without an extra client sync.
use super::{Device, Expected, Input, RemoteKind, Result, Simulation, Step, Workload, measure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use sync_simulation_host::{BodyTraffic, Fault, Request, admission};

#[derive(Clone, Copy, Debug, Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Injection {
    pub(super) kind: Fault,
    pub(super) at: u16,
}

impl Injection {
    pub(super) fn validate(self, work: Workload, remote: RemoteKind) -> Result<()> {
        let push = matches!(
            work,
            Workload::InitialPush | Workload::SinglePush | Workload::Offline | Workload::Move
        );
        let pull = matches!(work, Workload::InitialPull | Workload::SinglePull);
        let supported = match self.kind {
            Fault::AfterCommit => push && remote == RemoteKind::Api,
            Fault::UploadInterrupted => push && work != Workload::Move,
            Fault::WriteError | Fault::DiskFull => pull,
            Fault::NetworkError | Fault::Timeout | Fault::Throttle => push || pull,
            Fault::AfterWrite => false,
        };
        if !supported || !(1..=256).contains(&self.at) {
            return Err("Unsupported fault, workload, remote or trigger".into());
        }
        Ok(())
    }

    pub(super) fn run(
        self,
        input: &Input,
        simulation: &Simulation,
        device: &mut Device,
        steps: &mut Vec<Step>,
    ) -> Result<(f64, admission::Ledgers)> {
        let workload = input.config.workload;
        let work = async {
            for action in &workload.recipe().measure {
                steps.push(Step::Action(*action));
                measure(
                    device,
                    workload,
                    &input.entries,
                    std::slice::from_ref(action),
                )
                .await?;
            }
            Ok(())
        };
        let at = device
            .clock
            .run(device.inject(self.kind, (self.at - 1) as u8, work))?;
        steps.push(Step::fired(at));
        device.stats().borrow_mut().begin_recovery(at);
        let admission = if self.kind.crashes() {
            steps.push(Step::Restart);
            let mut previous = admission::checked(device)?;
            *device = simulation.restart(device)?;
            device.budget.enable_metrics();
            // Pull the accepted revision before retrying any remaining drafts.
            device.stats().borrow_mut().retry_count += 1;
            if self.kind == Fault::AfterCommit {
                device.clock.run(device.transfer(Request::Pull))?;
            }
            device.clock.run(device.transfer(Request::Push))?;
            previous.append(admission::checked(device)?);
            previous
        } else {
            // An extra directional sync could conceal a missing retry.
            steps.push(Step::ScheduledRetry);
            device.clock.run(device.retry_scheduled())?;
            admission::checked(device)?
        };
        Ok((at, admission))
    }
}

pub(super) struct Checkpoint {
    cursor: u64,
    changes: usize,
    expected_revisions: u64,
    identities: Option<BTreeMap<String, String>>,
}

impl Checkpoint {
    pub(super) fn new(input: &Input, simulation: &Simulation, device: &Device) -> Result<Self> {
        let workload = input.config.workload;
        let changes = workload.changes(input.entries.len());
        Ok(Self {
            cursor: simulation.cursor(),
            changes,
            expected_revisions: if workload.uploads() {
                changes as u64
            } else {
                0
            },
            identities: expected_identities(input, device)?,
        })
    }

    pub(super) fn verify(
        self,
        simulation: &Simulation,
        device: &Device,
        at: f64,
        metrics: &mut Value,
    ) -> Result<()> {
        let accepted = simulation
            .cursor()
            .checked_sub(self.cursor)
            .ok_or("Remote cursor regressed")?;
        if accepted != self.expected_revisions {
            return Err(format!(
                "Expected {} accepted revisions, got {accepted}",
                self.expected_revisions
            )
            .into());
        }
        if let Some(ids) = self.identities
            && ids != device.store.identities()
        {
            return Err("File identity changed during recovery".into());
        }
        let stats = device.stats().borrow();
        metrics["faultFired"] = json!(1);
        metrics["faultAtMs"] = json!(at);
        if stats.retry_count == 0
            || (stats.files_before_recovery < self.changes
                && stats.first_recovered_file_ms.is_none())
        {
            return Err("Missing recovery observation".into());
        }
        metrics["filesBeforeRecovery"] = json!(stats.files_before_recovery);
        metrics["firstRecoveredFileMs"] = json!(stats.first_recovered_file_ms);
        metrics["convergenceMs"] = json!(device.clock.elapsed() - at);
        metrics["retryCount"] = json!(stats.retry_count);
        metrics["commitAttempts"] = json!(stats.commit_attempts);
        metrics["acceptedRevisions"] = json!(accepted);

        Ok(())
    }
}

pub(super) fn add_traffic(metrics: &mut Value, actual: BodyTraffic, control: BodyTraffic) {
    let upload = actual.uploaded.saturating_sub(control.uploaded);
    let download = actual.downloaded.saturating_sub(control.downloaded);
    metrics["wireUploadBytes"] = json!(actual.uploaded);
    metrics["wireDownloadBytes"] = json!(actual.downloaded);
    metrics["referenceUploadBytes"] = json!(control.uploaded);
    metrics["referenceDownloadBytes"] = json!(control.downloaded);
    metrics["duplicateUploadBytes"] = json!(upload);
    metrics["duplicateDownloadBytes"] = json!(download);
    metrics["duplicateBytes"] = json!(upload + download);
}

fn expected_identities(input: &Input, device: &Device) -> Result<Option<BTreeMap<String, String>>> {
    let work = input.config.workload;
    if !matches!(work.recipe().expect, Expected::Modified | Expected::Moved) {
        return Ok(None);
    }
    let mut ids = device.store.identities();
    if work == Workload::Move {
        for entry in &input.entries[..work.changes(input.entries.len())] {
            let id = ids.remove(&entry.path).ok_or("Missing move identity")?;
            ids.insert(entry.moved(), id);
        }
    }
    Ok(Some(ids))
}
