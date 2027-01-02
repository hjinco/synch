//! Shared bounds for indexed, streaming work. A targeted lookup must fit
//! the protocol's ID limit. Larger windows only apply to unfiltered pages.
pub const PAGE: usize = 100;
