//! Shared resource admission for native and Wasm sync clients.
//!
//! [Byte budgets](memory::ByteBudget) own capacity, cache eviction, metrics
//! and adaptive stage targets. Each session gets its own [stage queue](memory::StageQueue)
//! for cancellation. Callers price work and retain authority over vault access.
//!
//! The [transfer driver](transfer::Driver) owns the existing per-direction
//! adaptive queues. The caller interprets protocol responses before reporting
//! an [outcome](transfer::Outcome). Neither policy opens files or sockets.
pub mod disk;
pub mod memory;
pub mod transfer;
