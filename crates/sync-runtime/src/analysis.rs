//! Replay pure decisions offline. Each covered file decision carries its
//! own inputs. External facts (including path rules) stay observations.
use crate::{
    driver, local,
    transfer::{v2, v3::evidence as v3},
};
use serde::Serialize;
use serde_json::Value;
use sync_trace::{
    Event, HostEvent, Startup, Trace,
    archive::Segment,
    evidence::{Detail, Evidence, Local},
};

#[derive(Serialize, Debug)]
pub struct Difference {
    pub sequence: String,
    pub expected: Detail,
    pub actual: Detail,
}

#[derive(Serialize, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Family {
    pub observations: usize,
    pub decisions: usize,
    pub status: &'static str,
    pub issue: Option<&'static str>,
    pub first_difference: Option<Difference>,
}

impl Family {
    fn empty() -> Self {
        Self {
            status: "unobserved",
            ..Default::default()
        }
    }

    pub fn failure(&self) -> bool {
        matches!(self.status, "unsupported" | "diverged")
    }

    fn check(
        &mut self,
        seq: u64,
        input: Evidence,
        after_gap: u64,
        execute: bool,
        compatible: bool,
    ) {
        if input.aliases_lost
            || [
                input.cause,
                input.file,
                input.path,
                input.edit,
                input.submission,
            ]
            .into_iter()
            .flatten()
            .any(|id| id <= after_gap)
        {
            self.issue.get_or_insert("Missing alias or causal history");
        }
        if !execute || !compatible {
            self.observations += 1;
            self.status = if execute { "unsupported" } else { "inspected" };
            return;
        }
        // Keep rendering the evidence following a mismatch without treating
        // a later matching decision as evidence of a clean run.
        if self.first_difference.is_some() {
            self.observations += 1;
            return;
        }
        match replay(input.detail) {
            None => self.observations += 1,
            Some(Err(reason)) => {
                self.observations += 1;
                self.issue.get_or_insert(reason);
            }
            Some(Ok(actual)) if actual == input.detail => self.decisions += 1,
            Some(Ok(actual)) => {
                self.first_difference = Some(Difference {
                    sequence: seq.to_string(),
                    expected: input.detail,
                    actual,
                });
                self.status = "diverged";
                return;
            }
        }
        self.status = if self.issue.is_some() {
            "partial"
        } else if self.decisions == 0 {
            "observed"
        } else {
            "matched"
        };
    }
}

// Only replay branches that have all their decision inputs in the archive.
fn replay(detail: Detail) -> Option<Result<Detail, &'static str>> {
    use Detail::*;
    Some(match detail {
        Window(event) => v3::window(event)?.map(Window),
        Push(event) => v3::replay(event)?.map(Push),
        Pull(event) => v3::pull::replay(event)?.map(Pull),
        Local(event) => local::evidence::replay(event)?.map(Local),
        Legacy(event) => Ok(Legacy(v2::pull::replay(event)?)),
        Effect(_) | Issue { .. } => return None,
    })
}

/// Preserve integer identity in both CLI reports and Wasm viewer rows.
pub fn portable(value: &mut Value) {
    match value {
        Value::Number(n)
            if n.as_u64()
                .is_some_and(|n| n > sync_platform::MAX_SAFE_INTEGER) =>
        {
            *value = Value::String(n.to_string())
        }
        Value::Array(items) => items.iter_mut().for_each(portable),
        Value::Object(object) => object.values_mut().for_each(portable),
        _ => {}
    }
}

pub fn startup(trace: &Trace) -> impl Iterator<Item = (u64, Startup)> + '_ {
    trace.records.iter().filter_map(|r| match r.event {
        Event::Host(HostEvent::Startup(stage)) => Some((r.seq, stage)),
        _ => None,
    })
}

pub fn evidence(trace: &Trace) -> impl Iterator<Item = (u64, Evidence)> + '_ {
    trace
        .records
        .iter()
        .filter_map(|record| match record.event {
            Event::Host(HostEvent::Evidence(e)) => Some((record.seq, e)),
            _ => None,
        })
}

/// Counts are events, not unique uploads. A retry can confirm a receipt
/// more than once, and no identifier survives a recording or store change.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Uploads {
    pub dispatched: usize,
    pub no_reply: usize,
    pub invalid_reply: usize,
    pub rejected: usize,
    pub request_errors: usize,
    pub ignored: usize,
    pub no_member_result: usize,
    pub exact_echoes: usize,
    pub accepted: usize,
    pub checked_retries: usize,
    pub later_edit_queued: usize,
    pub reopened: usize,
}

impl Uploads {
    fn observe(&mut self, event: sync_trace::evidence::push::Push) {
        use sync_trace::evidence::push::{Preserved, Push, Reply};
        match event {
            Push::Dispatch { .. } => self.dispatched += 1,
            Push::Response(Reply::Unobserved) => self.no_reply += 1,
            Push::Response(Reply::Invalid) => self.invalid_reply += 1,
            Push::Response(Reply::Accepted) => self.accepted += 1,
            Push::Response(Reply::Ignored) => self.ignored += 1,
            Push::Response(Reply::NoMemberResult) => self.no_member_result += 1,
            Push::RequestFailure(_) => self.request_errors += 1,
            Push::ExactEcho => self.exact_echoes += 1,
            Push::Rejected(_) => self.rejected += 1,
            Push::Recover {
                result: sync_trace::evidence::push::Recovery::Retry,
                ..
            } => self.checked_retries += 1,
            Push::Acknowledged(Preserved::Edited | Preserved::Recreated) => {
                self.later_edit_queued += 1
            }
            Push::Reopened { .. } => self.reopened += 1,
            _ => {}
        }
    }
}

/// Begin events state the negotiated protocol after the handshake. A
/// recording may start earlier than negotiation or span multiple sockets.
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Transfers {
    pub v2_started: usize,
    pub v3_started: usize,
    pub file_writes: usize,
    pub verified_moves: usize,
    pub committed_transactions: usize,
    pub checkpoints: usize,
    pub uncertain_results: usize,
}

impl Transfers {
    fn observe(&mut self, event: sync_trace::evidence::pull::Effect) {
        use sync_trace::evidence::pull::{Effect::*, ResultKind::*, Version};
        match event {
            Begin {
                version: Version::Whole,
                ..
            } => self.v2_started += 1,
            Begin {
                version: Version::Blocks,
                ..
            } => self.v3_started += 1,
            Written(Applied) => self.file_writes += 1,
            Written(Verified) => self.verified_moves += 1,
            Stored(Applied) => self.committed_transactions += 1,
            Checkpoint(Applied) => self.checkpoints += 1,
            Written(Unknown) | Stored(Unknown) | Checkpoint(Unknown) => self.uncertain_results += 1,
            _ => {}
        }
    }
}

#[derive(Serialize, Debug)]
pub struct Coverage {
    pub transfers: Transfers,
    #[serde(rename = "uploadEvents")]
    pub upload_events: Uploads,
    #[serde(rename = "crossSessionIdentity")]
    pub cross_session_identity: &'static str,
    pub local: Family,
    pub workers: Family,
    pub upload: Family,
    pub download: Family,
    pub effects: Family,
    pub legacy: Family,
    pub watcher: &'static str,
}

impl Coverage {
    pub fn families(&self) -> impl Iterator<Item = (&'static str, &Family)> {
        [
            ("Local", &self.local),
            ("Worker selection", &self.workers),
            ("V3 upload", &self.upload),
            ("V3 download", &self.download),
            ("Filesystem and store", &self.effects),
            ("V2 and upgrade", &self.legacy),
        ]
        .into_iter()
    }
}

/// `after_gap` is the end of the last missing range in this session, not
/// the start of every storage chunk. Aliases survive a normal chunk split.
pub fn analyze(segment: &Segment, after_gap: u64, execute: bool) -> Coverage {
    let manifest = segment.manifest;
    let available =
        |feature| manifest.engine == driver::ENGINE_ID && manifest.features & feature != 0;
    let mut result = Coverage {
        transfers: Transfers::default(),
        upload_events: Uploads::default(),
        cross_session_identity: "unproven",
        local: Family::empty(),
        workers: Family::empty(),
        upload: Family::empty(),
        download: Family::empty(),
        effects: Family::empty(),
        legacy: Family::empty(),
        watcher: "unobserved",
    };
    for (seq, input) in evidence(&segment.trace) {
        let (family, feature) = match input.detail {
            Detail::Window(_) => (&mut result.workers, driver::V3_PUSH),
            Detail::Push(event) => {
                result.upload_events.observe(event);
                (&mut result.upload, driver::V3_PUSH)
            }
            Detail::Pull(_) => (&mut result.download, driver::V3_PULL),
            Detail::Issue { .. } => (&mut result.effects, driver::EFFECTS),
            Detail::Effect(event) => {
                result.transfers.observe(event);
                (&mut result.effects, driver::EFFECTS)
            }
            Detail::Legacy(_) => (&mut result.legacy, driver::LEGACY),
            Detail::Local(event) => {
                if matches!(event, Local::Received(_)) {
                    result.watcher = "observed";
                }
                (&mut result.local, driver::LOCAL)
            }
        };
        family.check(seq, input, after_gap, execute, available(feature));
    }
    result
}
