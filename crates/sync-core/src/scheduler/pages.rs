//! Shared bounds for indexed, streaming work. A targeted lookup must fit
//! the protocol's ID limit. Larger windows only apply to unfiltered pages.
pub const PAGE: usize = 100;
pub const LARGE_LIST: usize = 1_000;
pub const DESKTOP_LIST: usize = 2_000;
pub const MAX_REFILLS: usize = 7;

pub fn listing_window(bytes: Option<u64>) -> usize {
    PAGE * (bytes.unwrap_or_default() / (48 << 20)).clamp(1, 5) as usize
}

pub fn pull_window(bytes: Option<u64>, wide: bool, desktop: bool) -> usize {
    if desktop {
        DESKTOP_LIST
    } else if wide {
        LARGE_LIST
    } else {
        listing_window(bytes)
    }
}
