//! Synchronous scheduling policy. Admission remains with the owner of the
//! resources, and dispatch still requires an authorization from sync-core.
pub mod blocks;
pub mod http;
pub mod local;
pub mod pages;
pub mod push;
pub mod ready;
pub mod window;
