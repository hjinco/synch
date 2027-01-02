//! Resolve the same host budget as Obsidian desktop before opening a session.
use sync_resources::memory::{ResourceLimits, budget};

pub(super) fn limits() -> ResourceLimits {
    for_host(total_bytes())
}

fn for_host(total: Option<u64>) -> ResourceLimits {
    let bytes = budget(total.map(|n| n as f64), false) as u64;
    ResourceLimits {
        bytes,
        // Even a small container needs space outside the protected lane.
        protected_bytes: (bytes / 4).max(1),
        ..Default::default()
    }
}

#[cfg(any(
    target_os = "macos",
    target_os = "linux",
    target_os = "android",
    target_os = "freebsd"
))]
fn total_bytes() -> Option<u64> {
    // SAFETY: sysconf takes only a platform-defined integer selector.
    let read = |key| {
        u64::try_from(unsafe { libc::sysconf(key) })
            .ok()
            .filter(|n| *n > 0)
    };
    let total = read(libc::_SC_PHYS_PAGES)?.checked_mul(read(libc::_SC_PAGESIZE)?)?;
    #[cfg(target_os = "linux")]
    let total = cgroup_limit(
        total,
        &std::fs::read_to_string("/proc/self/cgroup").unwrap_or_default(),
        |path| std::fs::read_to_string(path).ok(),
    );
    Some(total)
}

// An unlimited child still inherits every finite ancestor limit.
#[cfg(any(target_os = "linux", test))]
fn cgroup_limit(
    mut total: u64,
    membership: &str,
    read: impl Fn(&std::path::Path) -> Option<String>,
) -> u64 {
    use std::path::{Component, Path};
    for (root, file, unified) in [
        ("/sys/fs/cgroup", "memory.max", true),
        ("/sys/fs/cgroup/memory", "memory.limit_in_bytes", false),
    ] {
        let group = membership
            .lines()
            .find_map(|line| {
                let mut fields = line.splitn(3, ':');
                let id = fields.next()?;
                let controllers = fields.next()?;
                let matches = if unified {
                    id == "0" && controllers.is_empty()
                } else {
                    controllers.split(',').any(|c| c == "memory")
                };
                let path = Path::new(fields.next()?).strip_prefix("/").ok()?;
                (matches
                    && path
                        .components()
                        .all(|part| matches!(part, Component::Normal(_))))
                .then_some(path)
            })
            .unwrap_or(Path::new(""));
        for ancestor in group.ancestors() {
            if let Some(n) = read(&Path::new(root).join(ancestor).join(file))
                .and_then(|s| s.trim().parse::<u64>().ok())
                .filter(|n| *n > 0)
            {
                total = total.min(n);
            }
        }
    }
    total
}

#[cfg(windows)]
fn total_bytes() -> Option<u64> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: status is writable and its length is initialized as required.
    (unsafe { GlobalMemoryStatusEx(&mut status) } != 0).then_some(status.ullTotalPhys)
}

#[cfg(not(any(
    windows,
    target_os = "macos",
    target_os = "linux",
    target_os = "android",
    target_os = "freebsd"
)))]
fn total_bytes() -> Option<u64> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use sync_resources::memory::{ByteBudget, ResourceProfile};

    #[test]
    fn container_limits_apply_to_nested_groups_and_keep_bulk_capacity() {
        let total = 32 << 30;
        let read = |p: &std::path::Path| match p.to_str()?.replace('\\', "/").as_str() {
            "/sys/fs/cgroup/slice/task/memory.max" => Some("max".into()),
            "/sys/fs/cgroup/slice/memory.max" => Some("100663296\n".into()),
            "/sys/fs/cgroup/memory/jobs/memory.limit_in_bytes" => Some("1073741824".into()),
            "/sys/fs/cgroup/memory.max" => Some("2147483648".into()),
            _ => None,
        };
        assert_eq!(cgroup_limit(total, "4:cpu,memory:/jobs", read), 1 << 30);
        assert_eq!(cgroup_limit(total, "0::/../slice", read), 2 << 30);
        let small = cgroup_limit(total, "0::/slice/task", read);
        assert_eq!(small, 96 << 20);
        let budget = ByteBudget::<Vec<u8>, String>::for_sync(
            ResourceProfile::Cli,
            for_host(Some(small)),
            str::to_owned,
        )
        .unwrap();
        assert!(budget.fits_bulk(1 << 20));
        assert_eq!(for_host(Some(total)).bytes, 4 << 30);
        assert_eq!(for_host(None).bytes, 512 << 20);
    }
}
