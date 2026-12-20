use sync_content::{blob::WorkingBytes, ports::Read};
use sync_platform::Bytes;
use sync_resources::memory::{Hold, Reservation};

/// Whole-buffer reads reserve room for local copies and text merging.
/// Use the same estimate for admission, the actual read and any growth.
pub fn merge_working_bytes(size: f64) -> WorkingBytes {
    WorkingBytes(size * 8.0)
}

/// Local reads share the reservation held by the surrounding transfer.
/// Hosts can provide a stable read-and-hash operation or a streaming digest.
#[allow(async_fn_in_trait)]
pub trait VaultContent: Read {
    type Reservation: Reservation<Error = Self::Error> + Clone;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn size(&self, path: &str) -> Result<f64, Self::Error>;
    /// Hosts with file metadata must check that the file stayed stable through hashing.
    async fn read_and_hash(
        &self,
        path: &str,
        _size: f64,
        hold: Hold,
    ) -> Result<(String, Self::Bytes), Self::Error> {
        let bytes = self.read_held(path, hold.clone()).await?;
        self.hash_held(bytes, hold).await
    }

    /// A digest-only check must observe the same stable file as a verified read.
    /// Hosts that can stream the digest can avoid materializing the file here.
    async fn hash_file(
        &self,
        path: &str,
        reservation: &Self::Reservation,
    ) -> Result<String, Self::Error> {
        let size = self.size(path).await?;
        self.verified_read(path, size, reservation)
            .await
            .map(|(hash, _)| hash)
    }

    async fn read_for_merge(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<Self::Bytes, Self::Error> {
        reservation.retain(merge_working_bytes(size).0)?;
        let bytes = self.read_held(path, reservation.pin()?).await?;
        charge_growth(reservation, size, &bytes)?;
        Ok(bytes)
    }

    async fn verified_read(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<(String, Self::Bytes), Self::Error> {
        reservation.retain(merge_working_bytes(size).0)?;
        let (hash, bytes) = self.read_and_hash(path, size, reservation.pin()?).await?;
        charge_growth(reservation, size, &bytes)?;
        Ok((hash, bytes))
    }

    /// Whether the host can compare `text` before replacing the file.
    fn comparable(&self, text: &Self::Bytes, path: &str) -> Result<bool, Self::Error>;
}

// Charge only growth between the initial stat and the completed read.
fn charge_growth<R: Reservation>(
    reservation: &R,
    size: f64,
    bytes: &impl Bytes,
) -> Result<(), R::Error> {
    let extra = bytes.len() as f64 - size;
    if extra > 0.0 {
        reservation.retain(merge_working_bytes(extra).0)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
