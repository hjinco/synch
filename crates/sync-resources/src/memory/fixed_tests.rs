use super::{ByteBudget, FixedProfile::*, ResourceLimits};

type Memory = ByteBudget<Vec<u8>, String>;
const MIB: u64 = 1024 * 1024;

#[test]
fn profiles_cap_unknown_ram_without_changing_production_defaults() {
    let desktop = ResourceLimits {
        bytes: 160 * MIB,
        protected_bytes: 24 * MIB,
        initial_blocks: 2,
        max_blocks: 3,
        lookahead: 8,
        cpu_jobs: 2,
        disk_reads: 2,
        http_requests: 4,
    };
    let mobile = ResourceLimits {
        bytes: 64 * MIB,
        protected_bytes: 8 * MIB,
        initial_blocks: 1,
        max_blocks: 1,
        lookahead: 2,
        cpu_jobs: 1,
        disk_reads: 1,
        http_requests: 2,
    };
    let caps = ResourceLimits::default();
    for (profile, expected) in [
        (ObsidianDesktop, desktop),
        (Cli, desktop),
        (ObsidianMobile, mobile),
    ] {
        for total in [
            None,
            Some(f64::NAN),
            Some(-1.),
            Some(f64::INFINITY),
            Some(8e9),
        ] {
            let budget = Memory::fixed(profile, total, caps, caps, str::to_owned).unwrap();
            assert_eq!(budget.fixed_limits(), Some(expected));
            assert!(budget.fits(expected.bytes));
            assert!(!budget.fits(expected.bytes + 1));
        }
    }

    let legacy = Memory::new(None, str::to_owned).unwrap();
    assert_eq!(legacy.fixed_limits(), None);
    assert!(legacy.fits(512 * MIB));
    assert!(!legacy.fits(512 * MIB + 1));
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
            assert!(Memory::fixed(Cli, None, host, caller, str::to_owned).is_err());
        }
    }
}
