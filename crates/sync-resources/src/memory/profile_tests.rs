use super::{ByteBudget, ResourceLimits, ResourceProfile::*};

type Memory = ByteBudget<Vec<u8>, String>;
const MIB: u64 = 1024 * 1024;

#[test]
fn profiles_share_the_device_memory_ceiling() {
    let desktop = ResourceLimits {
        bytes: 512 * MIB,
        protected_bytes: 24 * MIB,
        initial_blocks: 4,
        max_blocks: 8,
        lookahead: 24,
        cpu_jobs: 8,
        disk_reads: 8,
        http_requests: 32,
    };
    let mobile = ResourceLimits {
        bytes: 256 * MIB,
        protected_bytes: 8 * MIB,
        initial_blocks: 2,
        max_blocks: 2,
        lookahead: 6,
        cpu_jobs: 4,
        disk_reads: 4,
        http_requests: 8,
    };
    let caps = ResourceLimits::default();
    for (profile, expected) in [
        (ObsidianDesktop, desktop),
        (
            Cli,
            ResourceLimits {
                cpu_jobs: std::thread::available_parallelism().map_or(1, |n| n.get() as u64),
                ..desktop
            },
        ),
        (ObsidianMobile, mobile),
    ] {
        for total in [None, Some(f64::NAN), Some(-1.), Some(f64::INFINITY)] {
            let adaptive = Memory::adaptive(profile, total, caps, caps, str::to_owned).unwrap();
            assert_eq!(adaptive.resource_limits(), Some(expected));
            assert_eq!(
                adaptive.bulk_capacity(),
                expected.bytes - expected.protected_bytes
            );
            assert!(adaptive.fits(expected.bytes));
            assert!(!adaptive.fits(expected.bytes + 1));
        }
    }

    let legacy = Memory::new(None, str::to_owned).unwrap();
    assert_eq!(legacy.resource_limits(), None);
    assert!(legacy.fits(512 * MIB));
    assert!(!legacy.fits(512 * MIB + 1));
}

#[test]
fn known_ram_below_the_ceiling_limits_admission() {
    let total = 2048 * MIB;
    for (profile, bytes) in [
        (ObsidianDesktop, total / 5),
        (Cli, total / 5),
        (ObsidianMobile, total / 10),
    ] {
        let budget = Memory::adaptive(
            profile,
            Some(total as f64),
            Default::default(),
            Default::default(),
            str::to_owned,
        )
        .unwrap();
        assert_eq!(budget.resource_limits().unwrap().bytes, bytes);
    }
}

#[test]
fn every_cap_can_only_reduce_the_profile() {
    let host = ResourceLimits {
        bytes: 80 * MIB,
        max_blocks: 1,
        cpu_jobs: 1,
        lookahead: 3,
        ..Default::default()
    };
    let caller = ResourceLimits {
        bytes: 120 * MIB,
        protected_bytes: 4 * MIB,
        initial_blocks: 5,
        max_blocks: 8,
        disk_reads: 1,
        http_requests: 3,
        ..Default::default()
    };
    let expected = ResourceLimits {
        bytes: 80 * MIB,
        protected_bytes: 4 * MIB,
        initial_blocks: 1,
        max_blocks: 1,
        lookahead: 3,
        cpu_jobs: 1,
        disk_reads: 1,
        http_requests: 3,
    };
    for (host, caller) in [(host, caller), (caller, host)] {
        assert_eq!(Cli.resolve(None, host, caller), Ok(expected));
        let tiny = ObsidianMobile.resolve(Some(19.), host, caller).unwrap();
        assert_eq!((tiny.bytes, tiny.protected_bytes), (1, 1));
        let low = ObsidianDesktop.resolve(Some(1009.), host, caller).unwrap();
        assert_eq!((low.bytes, low.protected_bytes), (201, 201));
    }
}

#[test]
fn invalid_caps_are_rejected_even_if_the_other_cap_would_hide_them() {
    let tiny = ResourceLimits {
        bytes: 1,
        ..Default::default()
    };
    for invalid in [
        ResourceLimits {
            bytes: 1 << 53,
            ..Default::default()
        },
        ResourceLimits {
            protected_bytes: 0,
            ..Default::default()
        },
        ResourceLimits {
            http_requests: u64::MAX,
            ..Default::default()
        },
        ResourceLimits {
            cpu_jobs: 0,
            ..Default::default()
        },
    ] {
        for (host, caller) in [(tiny, invalid), (invalid, tiny)] {
            assert!(Memory::adaptive(Cli, None, host, caller, str::to_owned).is_err());
        }
    }
}

#[test]
fn resolved_host_budgets_preserve_ram_shares_and_device_ceilings() {
    for (profile, mobile, ceiling) in [
        (ObsidianDesktop, false, 4096 * MIB),
        (Cli, false, 4096 * MIB),
        (ObsidianMobile, true, 1024 * MIB),
    ] {
        for gib in [2, 4, 8, 16, 32] {
            let total = gib * 1024 * MIB;
            let expected = if mobile {
                (total / 10).min(ceiling)
            } else {
                (total / 5).min(if gib < 8 { 512 * MIB } else { ceiling })
            };
            let bytes = super::budget(Some(total as f64), mobile) as u64;
            assert_eq!(bytes, expected);
            let cap = ResourceLimits {
                bytes,
                ..Default::default()
            };
            let budget = Memory::for_sync(profile, cap, str::to_owned).unwrap();
            assert_eq!(budget.resource_limits().unwrap().bytes, expected);
            assert!(budget.fits(expected));
            assert!(!budget.fits(expected + 1));
        }
        let cap = ResourceLimits {
            bytes: ceiling + 1,
            ..Default::default()
        };
        assert_eq!(
            profile
                .resolve(None, cap, Default::default())
                .unwrap()
                .bytes,
            ceiling
        );
    }
    let cap = ResourceLimits {
        bytes: 2048 * MIB,
        ..Default::default()
    };
    let restricted = ResourceLimits {
        bytes: 128 * MIB,
        ..Default::default()
    };
    assert_eq!(
        ObsidianDesktop
            .resolve(None, cap, Default::default())
            .unwrap()
            .bytes,
        2048 * MIB
    );
    assert_eq!(
        ObsidianDesktop
            .resolve(None, cap, restricted)
            .unwrap()
            .bytes,
        128 * MIB
    );
    assert_eq!(
        ObsidianDesktop
            .resolve(Some((2 * 1024 * MIB) as f64), cap, Default::default())
            .unwrap()
            .bytes,
        2048 * MIB / 5
    );
}

#[test]
fn exclusive_snapshots_can_exceed_the_ram_share_but_not_the_platform_ceiling() {
    for (profile, ceiling) in [(ObsidianMobile, 1024 * MIB), (ObsidianDesktop, 4096 * MIB)] {
        let memory = Memory::for_sync(profile, ResourceLimits::default(), str::to_owned).unwrap();
        assert!(memory.fits_whole_file(ceiling, super::Purpose::Other));
        assert!(!memory.fits_whole_file(ceiling + 1, super::Purpose::Other));
    }
}
