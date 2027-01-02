use super::*;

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
