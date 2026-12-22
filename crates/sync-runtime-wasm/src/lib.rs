// The release compiler expands the nested pull and recovery futures when
// computing the layout of the pull-only session. Keep those futures unboxed.
#![recursion_limit = "256"]

mod app;
mod application;
mod blob;
mod blocks;
mod config;
mod connection;
mod coordinator;
mod crypto;
mod crypto_host;
mod diagnostics;
#[cfg(feature = "test-support")]
mod fixtures;
mod history;
mod lifecycle;
mod local;
mod memory;
mod operations;
mod plan_index;
mod platform;
mod pull;
mod push;
mod realtime;
mod recovery;
mod rules;
mod scheduler;
mod store;
mod transfer;
mod transport;
mod vault;
