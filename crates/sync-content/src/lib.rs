//! Authenticated vault content on host-owned buffers.
//!
//! Hosts supply crypto, file access and transport. Callers own revision
//! selection, retry policy, publication and installation of verified bytes.
//!
//! Use [`upload::prepare`] to verify a source before sending it through
//! [`transfer::Driver`]. For reads, authenticate revision metadata with
//! [`crypto::Cipher::decrypt_metadata`] and pass its digest to [`blob::download`].
pub mod blob;
pub mod crypto;
mod identity;
pub mod ports;
pub mod stream;
pub mod transfer;
pub mod upload;
pub mod v3;

pub use crypto::{Context, Metadata, Operation};
pub use identity::{ContentIdentity, ContentRef, MissingContent};
pub use sync_resources::memory;
