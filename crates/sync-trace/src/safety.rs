//! Checks over witnessed effects. The checker does not run the planner,
//! infer success from commands, or read state from the machine doing replay.
use crate::{
    Event, HostEvent, Record, Settled,
    archive::Segment,
    evidence::{Detail, Evidence, Local, pull, push},
};
use pull::{Effect, Method, Pull, ResultKind, StorePhase};
use push::{Push, Reply};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
mod tests;
mod transfers;
mod work;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Check {
    UnsentEdit,
    StaleResult,
    AmbiguousCommit,
    DuplicatePublication,
    Completion,
    RecoveryProgress,
}

impl Check {
    fn prerequisite(self) -> &'static str {
        match self {
            Self::UnsentEdit => {
                "A verified replacement of an unsent edit and the final owner transaction"
            }
            Self::StaleResult => {
                "A delivered result, a newer edit and a committed queue transition"
            }
            Self::AmbiguousCommit => {
                "A durable dispatch with an uncertain result and its resolution"
            }
            Self::DuplicatePublication => "A confirmed publication linked to an edit and request",
            Self::Completion => "A reported completion with its pending work and retry gates",
            Self::RecoveryProgress => {
                "Another attempt on the same unresolved request or a confirmed transition"
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Status {
    Inconclusive,
    Checked,
    Warning,
    Violation,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Witness {
    pub sequence: u64,
    pub file: Option<u64>,
    pub related: Vec<u64>,
    pub possible_cause: Option<u64>,
    pub reason: &'static str,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub status: Status,
    pub checked: usize,
    pub first: Option<Witness>,
    pub missing: BTreeSet<&'static str>,
}

#[derive(Debug, Serialize, Default)]
pub struct Report(pub BTreeMap<Check, Finding>);

impl Report {
    fn get(&mut self, check: Check) -> &mut Finding {
        self.0.entry(check).or_insert_with(|| Finding {
            status: Status::Inconclusive,
            checked: 0,
            first: None,
            missing: BTreeSet::new(),
        })
    }
    fn checked(&mut self, check: Check) {
        let f = self.get(check);
        f.checked += 1;
        if f.first.is_none() && f.missing.is_empty() {
            f.status = Status::Checked;
        }
    }
    fn missing(&mut self, check: Check, reason: &'static str) {
        let f = self.get(check);
        f.missing.insert(reason);
        if f.first.is_none() {
            f.status = Status::Inconclusive;
        }
    }
    fn gap(&mut self, reason: &'static str) {
        for check in CHECKS {
            self.missing(check, reason);
        }
    }
    fn found(
        &mut self,
        check: Check,
        seq: u64,
        file: Option<u64>,
        earlier: Option<u64>,
        related: &[u64],
        reason: &'static str,
    ) {
        self.checked(check);
        let f = self.get(check);
        if f.first.is_none() {
            f.first = Some(Witness {
                sequence: seq,
                file,
                possible_cause: earlier,
                related: related.to_vec(),
                reason,
            });
            f.status = if check == Check::RecoveryProgress {
                Status::Warning
            } else {
                Status::Violation
            };
        }
    }
    pub fn violated(&self) -> bool {
        self.0.values().any(|f| f.status == Status::Violation)
    }
}

use Check::*;
const CHECKS: [Check; 6] = [
    UnsentEdit,
    StaleResult,
    AmbiguousCommit,
    DuplicatePublication,
    Completion,
    RecoveryProgress,
];

/// Sessions can interleave. Bound live correlation state even when a
/// deliberately fragmented export never closes its sessions.
#[derive(Default)]
pub struct Audits {
    active: BTreeMap<[u8; 16], History>,
    reports: BTreeMap<[u8; 16], Report>,
}

impl Audits {
    pub fn observe(&mut self, segment: &Segment) {
        let id = segment.manifest.session;
        let trace = &segment.trace;
        if self.active.len() >= 16
            && !self.active.contains_key(&id)
            && let Some((old, _)) = self.active.pop_first()
        {
            self.reports
                .entry(old)
                .or_default()
                .gap("Too many interleaved sessions");
        }
        let state = self.active.entry(id).or_default();
        let report = self.reports.entry(id).or_default();
        if state.end != trace.dropped {
            report.gap("Missing records before a checkpoint");
            *state = History::default();
        }
        for record in &trace.records {
            state.observe(record, report);
        }
        state.end = trace.end;
        if segment.closed
            && let Some(state) = self.active.remove(&id)
        {
            state.pending(report);
        }
    }

    pub fn finish(mut self) -> BTreeMap<[u8; 16], Report> {
        for (id, history) in self.active {
            let report = self.reports.entry(id).or_default();
            history.pending(report);
            report.gap("Unknown session tail");
        }
        for report in self.reports.values_mut() {
            for check in CHECKS {
                if report.get(check).checked == 0 {
                    report.missing(check, check.prerequisite());
                }
            }
        }
        self.reports
    }
}

#[derive(Default)]
struct History {
    end: u64,
    store: Option<u64>,
    transfers: transfers::Transfers,
}

impl History {
    fn pending(&self, report: &mut Report) {
        self.transfers.pending(report);
    }

    fn observe(&mut self, r: &Record, report: &mut Report) {
        if self
            .store
            .replace(r.after.store_epoch)
            .is_some_and(|old| old != r.after.store_epoch)
        {
            self.pending(report);
            self.transfers = Default::default();
        }
        match r.event {
            Event::Complete {
                complete: true,
                gates,
            }
            | Event::AfterScan {
                complete: true,
                gates,
                ..
            }
            | Event::Transferred {
                complete: true,
                gates,
            }
            | Event::Settle {
                result: Settled::Idle,
                gates,
                ..
            } => {
                let control = r.after.control;
                let turns = control.turns;
                // This is the scheduler's completion claim. Excluded files and
                // a pending retry are not equivalent to a clean completion.
                let deferred_scan = matches!(r.event,Event::AfterScan{scan,deferred_files,..} if deferred_files || scan.deferred_reads);
                if deferred_scan
                    || turns.pending.pull
                    || turns.pending.push
                    || control.issued.is_some()
                    || control.claims_pending
                    || control.rules_pending
                    || control.deferred_reads
                    || gates.retry
                    || gates.reconnect
                    || gates.debounce
                    || gates.local
                    || turns.execution != crate::Execution::Idle
                {
                    report.found(
                        Completion,
                        r.seq,
                        None,
                        None,
                        &[],
                        "Completion with scheduled work or an active gate",
                    );
                } else {
                    if self.transfers.outstanding() {
                        report.missing(
                            Completion,
                            "Selected work lacks a release or applicable exclusion",
                        );
                    } else {
                        report.checked(Completion);
                    }
                }
            }
            Event::Host(HostEvent::Evidence(e)) => {
                if e.aliases_lost || self.transfers.full() {
                    for check in CHECKS {
                        report.missing(check, "Identity or correlation limit reached");
                    }
                    self.transfers = Default::default();
                    if e.aliases_lost {
                        return;
                    }
                }
                self.transfers.observe(r.seq, e, report);
            }
            _ => {}
        }
    }
}
