use super::*;
use t::{Divergence, Trace, archive::MAX_PRIORITY};

fn placeholders(count: usize) -> Option<Vec<String>> {
    (count <= MAX_PRIORITY).then(|| vec![String::new(); count])
}

/// No production I/O. The only inputs are a bounded checkpoint and operations.
/// Expected results stay with the comparator in sync-trace.
pub fn replay(trace: &Trace) -> Result<t::Summary, Divergence> {
    let initial = trace.initial;
    let invalid = Divergence::InvalidCheckpoint;
    let ids = placeholders(initial.control.turns.priority).ok_or(invalid)?;
    let planner =
        p::Control::restore(initial.control.cast(), ids).ok_or(Divergence::InvalidCheckpoint)?;
    let mut engine = Engine {
        planner,
        epoch: initial.store_epoch,
        recorder: Some(t::Recorder::new(initial)),
    };
    let mut serial = 0;
    trace.replay(|state, op| {
        if state.control.generation == u64::MAX
            || state.control.last_delivery == u64::MAX
            || state.store_epoch == u64::MAX
        {
            return None;
        }
        serial += 1;
        engine.step(op, serial)?;
        let record = engine.recorder.as_ref()?.last()?;
        *state = record.after;
        Some(record.event)
    })
}

impl Engine {
    pub(super) fn replay_input(&mut self, input: t::Input, serial: usize) -> Option<()> {
        use t::Input::*;
        let save;
        let event = match input {
            Request(w) => p::Event::Request(w.cast()),
            Saved { matching_slot } => {
                save = match matching_slot {
                    Some(i) => self.save_at(i)?.to_owned(),
                    None => format!("new-{serial}"),
                };
                p::Event::Saved(&save)
            }
            LocalChanged { deferred } => p::Event::LocalChanged { deferred },
            RemoteChanged => p::Event::RemoteChanged,
            ScanCompleted(scan) => p::Event::ScanCompleted(scan.cast()),
            Ready(gates) => p::Event::Ready(gates.cast()),
            TimerFired(timer) => p::Event::TimerFired(timer.cast()),
            ClaimsPending(value) => p::Event::ClaimsPending(value),
            RulesPending(value) => p::Event::RulesPending(value),
        };
        self.observe(event);
        Some(())
    }
}

// The outer option rejects out-of-bounds counts. The inner option
// distinguishes an absent input from an explicitly empty priority list.
pub(super) fn priority(count: Option<usize>) -> Option<Option<Vec<String>>> {
    Some(match count {
        Some(n) => Some(placeholders(n)?),
        None => None,
    })
}

pub(super) fn failure(kind: t::Failure) -> Option<(Option<Kind>, u8)> {
    use t::Failure::*;
    let kind = match kind {
        Other => None,
        History => Some(Kind::History),
        Unavailable => Some(Kind::Unavailable),
        UpdateRequired => Some(Kind::UpdateRequired),
        Paused => Some(Kind::Paused),
        CommitRejected => Some(Kind::CommitRejected),
        Connection => Some(Kind::Connection),
        Rules => Some(Kind::Rules),
        TransferChanged { previous } => return Some((Some(Kind::TransferChanged), previous)),
        Dependencies(n) => Some(Kind::Dependencies(placeholders(n)?)),
    };
    Some((kind, 0))
}
