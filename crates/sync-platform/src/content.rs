//! File bytes, reservations and transfer callbacks supplied by each platform.
use crate::Bytes;

#[allow(async_fn_in_trait)]
pub trait Content {
    type Error;
    type Bytes: Bytes + Clone;
    type Reservation: Clone;
    type Transfer: Clone;
    /// Charges more bytes to a reservation without waiting.
    fn retain(&self, reservation: &Self::Reservation, bytes: f64) -> Result<(), Self::Error>;
    fn release(&self, reservation: &Self::Reservation);
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// A worker may take the buffer. Use the returned one afterwards.
    async fn hash(&self, bytes: Self::Bytes) -> Result<(String, Self::Bytes), Self::Error>;
    async fn begin(&self, transfer: &Self::Transfer, stage: &str) -> Result<(), Self::Error>;
    fn end(&self, transfer: &Self::Transfer, stage: &str, ok: bool);
}

#[allow(async_fn_in_trait)]
pub trait VaultContent: Content {
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn size(&self, path: &str) -> Result<f64, Self::Error>;
    /// Hashes a vault file, streaming large files where the host can.
    async fn hash_file(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<String, Self::Error>;
    /// Whether the host can compare `text` before replacing the file.
    fn comparable(&self, text: &Self::Bytes, path: &str) -> Result<bool, Self::Error>;
}
