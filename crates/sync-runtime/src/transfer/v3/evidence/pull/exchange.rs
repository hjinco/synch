//! Compare opaque contents only within this cycle. Use bounded arrays so a
//! cycle cannot force recording or offline analysis to allocate per path.
use super::{Project, Pull};
use sync_core::planner::{Planner, recovery::exchange::Step};

pub(in crate::transfer::v3) fn record(
    hashes: &[&str],
    disk: &[Option<String>],
    journaled: bool,
    plan: Option<&[Step]>,
    mut emit: impl FnMut(usize, Pull),
) {
    let mut originals = [0; 12];
    let mut observed = [0; 12];
    if hashes.len() > originals.len()
        || hashes.len() != disk.len()
        || hashes.len() < 2
        || plan.is_some_and(|steps| steps.len() > hashes.len() + 1)
    {
        emit(0, Pull::ExchangeUnavailable);
        return;
    }
    // Compare to the first matching source. A new value is distinct from
    // every source and has no identifying information.
    let label = |value: &str| {
        hashes
            .iter()
            .position(|&hash| hash == value)
            .map_or(13, |i| i as u8 + 1)
    };
    for (i, hash) in hashes.iter().enumerate() {
        originals[i] = label(hash);
        observed[i] = disk[i].as_deref().map_or(0, label);
    }
    let count = plan.map(|steps| steps.len() as u8);
    for index in 0..count.unwrap_or(0).max(1) {
        let step = plan.and_then(|steps| steps.get(index as usize)).copied();
        let from = match step {
            Some(Step::Move { from, .. } | Step::Restore { captured: from, .. })
                if from < hashes.len() =>
            {
                from
            }
            _ => 0,
        };
        emit(
            from,
            Pull::Exchange {
                originals,
                observed,
                journaled,
                index,
                steps: count,
                result: step.map(Project::project),
            },
        );
    }
}

pub(super) fn replay(event: Pull) -> Result<Pull, &'static str> {
    let Pull::Exchange {
        originals,
        observed,
        journaled,
        index,
        ..
    } = event
    else {
        return Err("Missing rename cycle inputs");
    };
    let count = originals.iter().take_while(|&&id| id != 0).count();
    if count < 2
        || index as usize > count
        || originals[count..]
            .iter()
            .chain(&observed[count..])
            .any(|id| *id != 0)
        || originals[..count]
            .iter()
            .enumerate()
            .any(|(i, &id)| id as usize > i + 1 || originals[id as usize - 1] != id)
        || observed[..count]
            .iter()
            .any(|&id| id != 0 && id != 13 && !originals.contains(&id))
    {
        return Err("Invalid rename cycle inputs");
    }
    let disk = observed.map(|id| (id != 0).then_some(id));
    let steps = Planner::exchange(&originals[..count], &disk[..count], journaled);
    if index as usize >= steps.as_ref().map_or(1, |plan| plan.len().max(1)) {
        return Err("Invalid rename cycle position");
    }
    Ok(Pull::Exchange {
        originals,
        observed,
        journaled,
        index,
        steps: steps.as_ref().map(|s| s.len() as u8),
        result: steps
            .and_then(|s| s.get(index as usize).copied())
            .map(Project::project),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn check_every_position_including_vacancy_duplicate_and_deferred_cycles() {
        let hashes = ["a", "b", "b"];
        for journaled in [true, false] {
            for disk in [
                [Some("a"), Some("b"), Some("b")],
                [Some("b"), None, Some("b")],
                [None, None, Some("b")],
                [Some("b"), Some("b"), Some("a")],
                [Some("c"), Some("b"), Some("a")],
            ] {
                let disk = disk.map(|d| d.map(str::to_owned));
                let steps = Planner::exchange(&hashes, &disk, journaled);
                let mut events = Vec::new();
                record(&hashes, &disk, journaled, steps.as_deref(), |_, e| {
                    events.push(e)
                });
                assert_eq!(events.len(), steps.as_ref().map_or(1, |s| s.len().max(1)));
                for mut event in events {
                    assert_eq!(replay(event), Ok(event));
                    let mut invalid = event;
                    if let Pull::Exchange { index, steps, .. } = &mut invalid {
                        *index = steps.unwrap_or(0).max(1);
                    }
                    assert!(replay(invalid).is_err());
                    let Pull::Exchange { result, .. } = &mut event else {
                        panic!()
                    };
                    *result = Some(sync_trace::File::Restore {
                        captured: 99,
                        to: 98,
                    });
                    assert_ne!(replay(event), Ok(event));
                }
            }
        }
        record(&["a"; 13], &vec![None; 13], true, None, |_, e| {
            assert!(replay(e).is_err())
        });
    }
}
