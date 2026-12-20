//! Content-specific upload responses for the shared transfer driver.
pub mod v2;
pub use sync_resources::transfer::{Direction, Driver, Host, Outcome, congested};
pub use v2::Uploaded;

/// Keep the original transport error for diagnostics and retries.
pub enum UploadFailure<E> {
    Host(E),
    Rejected { error: E, status: u16, code: String },
}
