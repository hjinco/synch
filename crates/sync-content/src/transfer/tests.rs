use super::*;
use Direction::{Download, Upload};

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
fn batch(lane: &mut Admission, now: &mut f64) -> usize {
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
        let mut lane = Admission::default();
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
    let mut lane = Admission::default();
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
    let mut lane = Admission::default();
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
    let mut lane = Admission::default();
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
    assert_eq!(rejected_upload_bytes(409), Some(0.));
    assert_eq!(rejected_upload_bytes(413), None);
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

#[test]
fn directions_admit_independently_and_release_in_fifo_order() {
    let mut queue = Transfers::default();
    for direction in [Upload, Download] {
        for id in 0..10 {
            let ready = queue.submit(direction, id, 0.).unwrap();
            if id < 8 {
                assert_eq!(ready, [id]);
            } else {
                assert!(ready.is_empty());
            }
        }
    }
    queue.failed(Upload, 1., true);
    assert_eq!(queue.release(Download, 1.), [8]);
    for _ in 0..4 {
        assert!(queue.release(Upload, 1.).is_empty());
    }
    assert_eq!(queue.release(Upload, 1.), [8]);
    assert_eq!(queue.release(Upload, 1.), [9]);
    assert_eq!(queue.release(Download, 1.), [9]);
}

#[test]
fn sustained_demand_admits_the_next_two_jobs_when_a_probe_starts() {
    let mut queue = Transfers::default();
    for id in 0..24 {
        queue.submit(Upload, id, 0.).unwrap();
    }
    for id in 1..=4 {
        let time = f64::from(id) * 500.;
        queue.succeeded(Upload, 100., time);
        let next = queue.release(Upload, time);
        if id == 4 {
            assert_eq!(next, [11, 12]);
        } else {
            assert_eq!(next, [7 + id]);
        }
    }
}

#[test]
fn close_returns_only_waiting_jobs_and_drains_both_directions() {
    let mut queue = Transfers::default();
    for id in 0..10 {
        queue.submit(Upload, id, 0.).unwrap();
        queue.submit(Download, id + 10, 0.).unwrap();
    }
    assert_eq!(queue.close(), [8, 9, 18, 19]);
    assert!(queue.close().is_empty());
    assert_eq!(queue.submit(Upload, 20, 1.), Err(20));
    for direction in [Download, Upload] {
        for _ in 0..8 {
            assert!(!queue.drained());
            assert!(queue.release(direction, 2.).is_empty());
        }
    }
    assert!(queue.drained());
    assert_eq!(queue.submit(Download, 21, 3.), Err(21));
}

#[test]
fn upload_rejections_distinguish_quota_from_file_size_only_for_413() {
    assert_eq!(
        Uploaded::rejection(413, "quota_exceeded"),
        Some(Uploaded::Quota)
    );
    for code in ["", "file_too_large"] {
        assert_eq!(Uploaded::rejection(413, code), Some(Uploaded::TooLarge));
    }
    assert_eq!(Uploaded::rejection(503, "quota_exceeded"), None);
}
