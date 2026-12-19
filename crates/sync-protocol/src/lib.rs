//! Client wire formats, session negotiation and request lifetimes shared by
//! the native and Wasm hosts. The runtime decides which operations to send.

pub mod realtime;
pub mod transport;
