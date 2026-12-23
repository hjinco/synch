use crate::scenarios::Scenario;

// Remove contiguous chunks while retaining the same failure and any
// prerequisites (for example, a create before a rename).
pub fn minimize(
    mut s: Scenario,
    mut fails: impl FnMut(&Scenario) -> Result<bool, String>,
) -> Result<Scenario, String> {
    use sync_simulation_host::replay::reduce_chunks;
    reduce_chunks(&mut s, |s| &mut s.rounds, Scenario::valid, &mut fails)?;
    for i in 0..s.rounds.len() {
        reduce_chunks(
            &mut s,
            |s| &mut s.rounds[i].edits,
            Scenario::valid,
            &mut fails,
        )?;
    }
    reduce_chunks(&mut s, |s| &mut s.scans, Scenario::valid, &mut fails)?;
    if s.timeline.is_some() {
        reduce_chunks(
            &mut s,
            |s| s.timeline.as_mut().unwrap(),
            Scenario::valid,
            &mut fails,
        )?;
    }
    reduce_chunks(&mut s, |s| &mut s.actions, Scenario::valid, &mut fails)?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scenarios::Action::*;
    #[test]
    fn reduction_preserves_the_required_create_and_failure() {
        let mut s = Scenario::generate(1);
        s.actions = vec![(0, Pull), (1, Save(3)), (0, Reopen), (1, Delete), (1, Scan)];
        let reduced = minimize(s, |candidate| {
            assert!(candidate.valid());
            Ok(candidate.actions.iter().any(|(_, a)| matches!(a, Delete)))
        })
        .unwrap();
        assert!(reduced.timeline.unwrap().is_empty());
        assert!(matches!(&reduced.actions[..], [(1, Save(3)), (1, Delete)]));
    }

    #[test]
    fn reduction_preserves_the_exact_scan_trial_without_renumbering() {
        let scenario = (1..=64)
            .map(|seed| Scenario::generate_with_edits(seed, true))
            .find(|s| s.scans.len() == 3)
            .unwrap();
        let wanted = scenario.scans[1];
        let reduced = minimize(scenario, |candidate| {
            assert!(candidate.valid());
            Ok(candidate.scans.contains(&wanted))
        })
        .unwrap();
        assert_eq!(reduced.scans, [wanted]);
        assert!(reduced.actions.is_empty() && reduced.timeline.unwrap().is_empty());
    }

    #[test]
    fn a_failed_worker_stops_before_the_next_candidate() {
        let mut s = Scenario::generate(1);
        s.actions = vec![(0, Pull), (1, Scan)];
        let mut attempts = 0;
        let result = minimize(s, |_| {
            attempts += 1;
            Err("Bun IPC: timeout".into())
        });
        assert_eq!(result.unwrap_err(), "Bun IPC: timeout");
        assert_eq!(attempts, 1);
    }
}
