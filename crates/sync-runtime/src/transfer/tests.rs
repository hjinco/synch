use super::*;

fn sample(rate: f64, latency: f64) -> Sample {
    Sample { rate, latency }
}

#[test]
fn sustained_throughput_loss_and_latency_growth_reduce_even_at_the_ceiling() {
    let mut policy = Policy {
        limit: MAX_ACTIVE,
        ..Policy::default()
    };
    policy.observe(sample(1.0, 500.0), 2_000.0);
    policy.observe(sample(0.5, 1_000.0), 4_000.0);
    assert_eq!(policy.limit, MAX_ACTIVE);
    policy.observe(sample(0.5, 1_000.0), 6_000.0);
    assert_eq!(policy.limit, MAX_ACTIVE / 2);
}

#[test]
fn successful_probes_can_repeat_but_excess_latency_rolls_back_the_extra_slot() {
    let mut policy = Policy::default();
    assert_eq!(policy.limit, 8);
    policy.observe(sample(1.0, 500.0), 2_000.0);
    assert_eq!(policy.limit, 9);
    policy.observe(sample(1.3, 500.0), 4_000.0);
    assert_eq!(policy.limit, 9);
    policy.observe(sample(1.3, 500.0), 6_000.0);
    assert_eq!(policy.limit, 10);
    policy.observe(sample(1.8, 1_100.0), 8_000.0);
    assert_eq!(policy.limit, 9);
}

#[test]
fn plateau_rolls_back_until_the_cooldown_expires() {
    let mut policy = Policy::default();
    policy.observe(sample(1.0, 500.0), 2_000.0);
    policy.observe(sample(1.02, 500.0), 4_000.0);
    assert_eq!(policy.limit, 8);
    policy.observe(sample(1.0, 500.0), 6_000.0);
    assert_eq!(policy.limit, 8);
    policy.observe(sample(1.0, 500.0), 14_000.0);
    assert_eq!(policy.limit, 9);
}

#[test]
fn one_reduction_per_burst_survives_idle_and_allows_recovery() {
    let mut policy = Policy::default();
    policy.congested(0.0);
    policy.congested(1.0);
    policy.idle();
    policy.observe(sample(0.5, 500.0), 2_000.0);
    assert_eq!(policy.limit, 4);
    policy.observe(sample(0.5, 500.0), 10_000.0);
    assert_eq!(policy.limit, 5);
    policy.observe(sample(0.7, 500.0), 12_000.0);
    policy.observe(sample(0.7, 500.0), 14_000.0);
    assert_eq!(policy.limit, 6);
}

#[test]
fn idle_abandons_probes_and_repeated_changes_stay_in_bounds() {
    let mut policy = Policy::default();
    policy.observe(sample(1.0, 500.0), 2_000.0);
    policy.idle();
    assert_eq!(policy.limit, 8);
    for i in 1..=20 {
        policy.observe(sample(2_f64.powi(i), 500.0), f64::from(i) * 2_000.0);
    }
    assert_eq!(policy.limit, MAX_ACTIVE);
    for i in 0..6 {
        policy.congested(41_000.0 + f64::from(i) * 5_000.0);
    }
    assert_eq!(policy.limit, 1);
}

// Complete each wave together, then release its slots one at a time as the
// host's promise callbacks run. No wall clock or network is involved.
fn batch(lane: &mut TransferLane, now: &mut f64) -> usize {
    let mut queued = 48;
    let mut active = lane.admit(*now, 0, queued);
    queued -= active;
    let mut peak = active;
    while active > 0 {
        *now += 100.0;
        let completed = active;
        for _ in 0..completed {
            lane.succeeded(100.0, 100.0);
        }
        for _ in 0..completed {
            active -= 1;
            let count = lane.admit(*now, active, queued);
            queued -= count;
            active += count;
            peak = peak.max(active);
        }
    }
    assert_eq!(queued, 0);
    peak
}

#[test]
fn short_gaps_pause_the_clock_and_preserve_learning_across_batches() {
    for gap in [0.0, 4_000.0] {
        let mut lane = TransferLane::default();
        let mut now = 0.0;
        for i in 0..12 {
            batch(&mut lane, &mut now);
            if i >= 3 {
                now += gap;
            }
        }
        assert!(batch(&mut lane, &mut now) >= 9);
    }
}

#[test]
fn long_gaps_discard_partial_windows_and_unfinished_probes() {
    let mut lane = TransferLane::default();
    let mut now = 0.0;
    for _ in 0..12 {
        assert_eq!(batch(&mut lane, &mut now), 8);
        now += 10_000.0;
    }
    for _ in 0..4 {
        batch(&mut lane, &mut now);
    }
    assert_eq!(batch(&mut lane, &mut now), 9);
    now += 10_000.0;
    assert_eq!(batch(&mut lane, &mut now), 8);
}

#[test]
fn application_failure_discards_observations_without_lowering_the_limit() {
    let mut lane = TransferLane::default();
    let mut now = 0.0;
    for _ in 0..3 {
        batch(&mut lane, &mut now);
    }
    assert_eq!(lane.admit(now, 0, 1), 1);
    lane.failed(now, false);
    lane.admit(now, 0, 0);
    assert_eq!(batch(&mut lane, &mut now), 8);
    assert_eq!(batch(&mut lane, &mut now), 8);
}

#[test]
fn only_busy_successes_count_and_both_window_thresholds_must_be_met() {
    let mut lane = TransferLane::default();
    assert_eq!(lane.admit(0.0, 0, 8), 8);
    lane.succeeded(100.0, 500.0);
    assert_eq!(lane.admit(500.0, 7, 10), 1);
    for _ in 0..3 {
        lane.succeeded(100.0, 500.0);
    }
    assert_eq!(lane.admit(2_500.0, 5, 10), 3);
    lane.succeeded(100.0, 500.0);
    assert_eq!(lane.admit(2_500.0, 7, 10), 2);
    for _ in 0..4 {
        lane.succeeded(200.0, 500.0);
    }
    assert_eq!(lane.admit(4_499.9, 5, 10), 4);
    assert!(matches!(lane.policy.observation, Observation::Probing(_)));
    lane.admit(4_500.0, 9, 10);
    assert!(matches!(lane.policy.observation, Observation::Empty));
}

#[test]
fn duplicate_uploads_succeed_without_counting_transferred_bytes() {
    assert_eq!(uploaded_bytes(201, 50.0), Some(50.0));
    assert_eq!(uploaded_bytes(409, 50.0), Some(0.0));
    assert_eq!(uploaded_bytes(413, 50.0), None);
    assert!(!download_succeeded(409));
    assert!(download_succeeded(206));
    assert!(!download_succeeded(300));
}

#[test]
fn timeouts_and_overload_reduce_concurrency_but_application_errors_do_not() {
    for status in [408, 429, 502, 503, 504] {
        assert!(congested(Some(status), None, None));
    }
    for status in [401, 409, 413, 500] {
        assert!(!congested(Some(status), None, None));
    }
    assert!(congested(None, Some("TimeoutError"), None));
    for code in ["ETIMEDOUT", "ESOCKETTIMEDOUT"] {
        assert!(congested(None, None, Some(code)));
    }
}
