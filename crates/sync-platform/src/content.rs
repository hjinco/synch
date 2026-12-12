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
    fn end(&self, transfer: &Self::Transfer, stage: &str, ok: bool) -> Result<(), Self::Error>;

    /// Wait for admission before polling file or crypto work.
    async fn run_stage<T>(
        &self,
        transfer: &Self::Transfer,
        stage: &str,
        work: impl Future<Output = Result<T, Self::Error>>,
        success: impl FnOnce(&T) -> bool,
    ) -> Result<T, Self::Error> {
        self.begin(transfer, stage).await?;
        self.finish_stage(transfer, stage, work.await, success)
    }

    /// Always close the stage. A diagnostic failure must preserve the original
    /// operation error so callers can still recognize retries and conflicts.
    fn finish_stage<T>(
        &self,
        transfer: &Self::Transfer,
        stage: &str,
        result: Result<T, Self::Error>,
        success: impl FnOnce(&T) -> bool,
    ) -> Result<T, Self::Error> {
        let recorded = self.end(transfer, stage, result.as_ref().is_ok_and(success));
        let value = result?;
        recorded?;
        Ok(value)
    }
}

/// Whole-buffer reads reserve room for local copies and text merging.
/// Use the same estimate for admission, the actual read and any growth.
pub fn merge_working_bytes(size: f64) -> f64 {
    size * 8.0
}

#[allow(async_fn_in_trait)]
pub trait VaultContent: Content {
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn size(&self, path: &str) -> Result<f64, Self::Error>;
    /// Hosts with file metadata must check that the file stayed stable through hashing.
    async fn read_and_hash(&self, path: &str) -> Result<(String, Self::Bytes), Self::Error> {
        self.hash(self.read(path).await?).await
    }

    /// The file can grow between the initial stat and the read.
    fn charge_growth(
        &self,
        reservation: &Self::Reservation,
        size: f64,
        bytes: &Self::Bytes,
    ) -> Result<(), Self::Error> {
        let extra = bytes.len() as f64 - size;
        if extra > 0.0 {
            self.retain(reservation, merge_working_bytes(extra))?;
        }
        Ok(())
    }

    async fn read_for_merge(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<Self::Bytes, Self::Error> {
        self.retain(reservation, merge_working_bytes(size))?;
        let bytes = self.read(path).await?;
        self.charge_growth(reservation, size, &bytes)?;
        Ok(bytes)
    }

    async fn verified_read(
        &self,
        path: &str,
        size: f64,
        reservation: &Self::Reservation,
    ) -> Result<(String, Self::Bytes), Self::Error> {
        self.retain(reservation, merge_working_bytes(size))?;
        let (hash, bytes) = self.read_and_hash(path).await?;
        self.charge_growth(reservation, size, &bytes)?;
        Ok((hash, bytes))
    }

    /// Whether the host can compare `text` before replacing the file.
    fn comparable(&self, text: &Self::Bytes, path: &str) -> Result<bool, Self::Error>;
}
