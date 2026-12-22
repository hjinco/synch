use super::*;

fn request(i: usize) -> HttpSample {
    HttpSample {
        started: i as f64 * 70.,
        finished: i as f64 * 70. + 40.,
        bytes: 1000,
        note_ms: Some(60.),
    }
}

fn window(
    policy: &mut Controller,
    first: usize,
    mut target: u64,
    busy: bool,
    change: impl Fn(&mut HttpSample),
) -> u64 {
    for i in first..first + 8 {
        let mut sample = request(i);
        change(&mut sample);
        target = policy.observe(sample, 1, busy, 1, target, 6);
    }
    target
}

#[test]
fn sustained_demand_probes_one_slot_and_requires_faster_transfers_and_timely_notes() {
    for (bytes, latency, expected) in [
        (1000, Some(60.), 4),
        (1200, Some(61.), 4),
        (1200, None, 4),
        (1200, Some(60.), 5),
    ] {
        let mut policy = Controller::default();
        assert_eq!(window(&mut policy, 0, 4, false, |_| {}), 4);
        assert_eq!(window(&mut policy, 8, 4, true, |_| {}), 5);
        assert_eq!(
            window(&mut policy, 16, 5, true, |s| {
                s.bytes = bytes;
                s.note_ms = latency;
            }),
            expected
        );
    }
}

#[test]
fn spike_bandwidth_drop_and_growing_queue_back_off_even_at_cap() {
    for (queue, duration, bytes, expected) in
        [(1, 100., 1500, 4), (1, 100., 500, 2), (3, 40., 1200, 2)]
    {
        let mut policy = Controller::default();
        let mut target = window(&mut policy, 0, 4, true, |_| {});
        assert_eq!(target, 5);
        for i in 8..16 {
            let mut sample = request(i);
            sample.finished = sample.started + duration;
            sample.bytes = bytes;
            target = policy.observe(sample, queue, true, 1, target, 5);
        }
        assert_eq!(target, expected);
    }
    let mut policy = Controller::default();
    let mut target = 6;
    for i in 0..16 {
        target = policy.observe(request(i), if i < 8 { 1 } else { 3 }, true, 1, target, 6);
    }
    assert_eq!(target, 3);
}

#[test]
fn percentile_uses_only_current_notes_across_full_and_partial_windows() {
    let mut window = Window::default();
    for notes in [256, 0, 1, 20, 21, 233] {
        let mut sample = None;
        let mut expected = Vec::new();
        for i in 0..256 {
            let note_ms = (i < notes).then(|| ((i * 97) % 137) as f64);
            expected.extend(note_ms);
            sample = window.push(
                HttpSample {
                    started: i as f64,
                    finished: i as f64 + 1.,
                    bytes: 32,
                    note_ms,
                },
                1,
                true,
                1,
            );
        }
        expected.sort_unstable_by(f64::total_cmp);
        let rank = (notes * 95usize).div_ceil(100);
        assert_eq!(
            sample.unwrap().note_p95,
            rank.checked_sub(1).map(|i| expected[i])
        );
        assert!(window.notes.is_empty());
    }
}

#[test]
fn refilling_a_page_does_not_signal_persistent_queue_growth() {
    for (before, after) in [
        ([8, 6, 4, 2, 0, 0, 0, 0], [16; 8]),
        ([8, 7, 6, 5, 4, 3, 2, 1], [20, 18, 16, 14, 12, 10, 8, 6]),
        ([3; 8], [30, 3, 3, 3, 3, 3, 3, 3]),
    ] {
        let mut policy = Controller::default();
        let mut target = 12;
        for (index, queued) in before.into_iter().chain(after).enumerate() {
            target = policy.observe(request(index), queued, queued > 0, 1, target, 12);
        }
        assert_eq!(target, 12);
        assert_eq!(policy.backoff(1200., target), 6);
    }
}

#[test]
fn a_throughput_collapse_still_backs_off_after_a_page_refill() {
    let mut policy = Controller::default();
    let mut target = 12;
    for i in 0..16 {
        let mut sample = request(i);
        if i >= 8 {
            sample.bytes /= 2;
            sample.finished = sample.started + 100.;
        }
        let queued = if i < 8 { 7 - i } else { 16 };
        target = policy.observe(sample, queued, queued > 0, 1, target, 12);
    }
    assert_eq!(target, 6);
}

#[test]
fn throttling_coalesces_then_recovers_after_cooldown() {
    let mut policy = Controller::default();
    assert_eq!(policy.backoff(0., 4), 2);
    assert_eq!(policy.backoff(100., 2), 2);
    assert_eq!(window(&mut policy, 2, 2, true, |_| {}), 2);
    assert_eq!(window(&mut policy, 80, 2, true, |_| {}), 3);
    assert_eq!(window(&mut policy, 88, 3, true, |s| s.bytes = 2000), 3);
    assert_eq!(window(&mut policy, 96, 3, true, |_| {}), 4);
    assert_eq!(policy.backoff(8000., 4), 2);
    assert_eq!(policy.backoff(8700., 2), 1);
    assert_eq!(policy.backoff(9400., 1), 1);
}

#[test]
fn lost_demand_expiry_and_clock_reversal_undo_unverified_probes() {
    for i in [0, 200] {
        let mut policy = Controller::default();
        assert_eq!(window(&mut policy, 0, 4, true, |_| {}), 5);
        assert_eq!(policy.observe(request(i), 1, true, 1, 5, 6), 4);
    }
    let mut policy = Controller::default();
    assert_eq!(window(&mut policy, 0, 4, true, |_| {}), 5);
    assert_eq!(window(&mut policy, 8, 5, false, |s| s.bytes = 2000), 4);
    assert_eq!(
        window(&mut policy, 20, 4, true, |s| s.finished = f64::NAN),
        4
    );
    assert_eq!(policy.window.count, 0);
}

#[test]
fn resolved_caps_apply_to_seed_and_probes() {
    type Memory = ByteBudget<Vec<u8>, String>;
    let cap = |http_requests| ResourceLimits {
        http_requests,
        ..Default::default()
    };
    for (profile, seed, limit) in [
        (ResourceProfile::Cli, 12, 32),
        (ResourceProfile::ObsidianDesktop, 24, 32),
        (ResourceProfile::ObsidianMobile, 8, 8),
    ] {
        for (host, caller) in [(50, 50), (20, 50), (5, 7), (7, 5), (1, 2), (2, 1)] {
            let adaptive =
                Memory::adaptive(profile, None, cap(host), cap(caller), str::to_owned).unwrap();
            let snapshot = adaptive.scheduling_snapshot().unwrap();
            assert_eq!(snapshot.limits.http_requests, limit.min(host).min(caller));
            assert_eq!(snapshot.targets.http_requests, seed.min(host).min(caller));
            assert_eq!(snapshot.baseline, snapshot.targets);
            if profile == ResourceProfile::ObsidianMobile {
                assert_eq!(
                    (snapshot.targets.cpu_jobs, snapshot.targets.disk_reads),
                    (4, 4)
                );
            }
            adaptive.cancel("closed".into());
            adaptive.http_congested(100.);
            assert_eq!(adaptive.scheduling_targets(), Some(snapshot.baseline));
        }
    }
    assert!(Memory::adaptive(ResourceProfile::Cli, None, cap(1), cap(0), str::to_owned).is_err());
}

#[test]
fn a_short_dispatch_window_leaves_room_for_a_probe_without_raising_block_caps() {
    for (max_blocks, seed, cap) in [(8, 8, 13), (4, 9, 9), (1, 6, 6)] {
        let host = ResourceLimits {
            lookahead: 5,
            max_blocks,
            ..Default::default()
        };
        let memory = ByteBudget::<Vec<u8>, String>::for_sync(
            ResourceProfile::ObsidianDesktop,
            host,
            str::to_owned,
        )
        .unwrap();
        let snapshot = memory.scheduling_snapshot().unwrap();
        assert_eq!(snapshot.limits.http_requests, cap);
        assert_eq!(snapshot.targets.http_requests, seed);
        assert_eq!(snapshot.targets.blocks, 4.min(max_blocks));
    }
}

// Eight requests in flight, two waiting for the second round trip.
fn burst(policy: &mut Controller, cap: u64) -> u64 {
    let mut target = 8;
    for i in 0..10 {
        let started = (i / 8) as f64 * 160.;
        let queued = 2usize.saturating_sub(i);
        target = policy.observe(
            HttpSample {
                started,
                finished: started + 160.,
                note_ms: Some(started + 160.),
                bytes: 1024,
            },
            queued,
            queued > 0,
            (10 - i as u64).min(8),
            target,
            cap,
        );
    }
    target
}

#[test]
fn a_wider_burst_must_use_the_extra_slots_and_keep_notes_timely() {
    for (count, note_ms, expected) in [(10, 160., 12), (8, 160., 8), (10, 321., 8)] {
        let mut policy = Controller::default();
        let mut target = burst(&mut policy, 12);
        assert_eq!(target, 12);
        for active in (1..=count).rev() {
            target = policy.observe(
                HttpSample {
                    started: 320.,
                    finished: 480.,
                    bytes: 1024,
                    note_ms: Some(note_ms),
                },
                0,
                false,
                active,
                target,
                12,
            );
        }
        assert_eq!(target, expected);
    }
}

#[test]
fn wide_probes_expire_and_throttle_relative_to_the_confirmed_width() {
    let mut policy = Controller::default();
    assert_eq!(burst(&mut policy, 32), 16);
    assert_eq!(policy.observe(request(200), 0, false, 1, 16, 32), 8);
    let mut policy = Controller::default();
    assert_eq!(burst(&mut policy, 32), 16);
    assert_eq!(policy.backoff(400., 16), 4);
    assert_eq!(policy.backoff(410., 4), 4);
}

#[test]
fn out_of_order_replies_include_the_earliest_start_in_the_rate() {
    let mut window = Window::default();
    for i in 0..8 {
        let mut sample = request(i);
        sample.started = if i == 7 { 0. } else { 100. };
        sample.finished = 600.;
        let result = window.push(sample, 0, false, 8 - i as u64);
        if i == 7 {
            assert_eq!(result.unwrap().rate, 8000. / 600.);
        } else {
            assert!(result.is_none());
        }
    }
}
