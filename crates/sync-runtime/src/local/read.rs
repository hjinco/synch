//! Reserve memory before reading. Keep event reservations across retries.
pub async fn hash_listed<R, E>(
    size: f64,
    reserve: impl AsyncFnOnce(f64) -> Result<R, E>,
    hash: impl AsyncFnOnce() -> Result<String, E>,
) -> Result<String, E> {
    let _reservation = reserve(size).await?;
    hash().await
}

/// Pull and recovery already own a reservation. Extend it without waiting
/// while holding the file path.
pub(crate) async fn hash_file<H: sync_platform::VaultContent>(
    host: &H,
    path: &str,
    size: f64,
    reservation: &H::Reservation,
) -> Result<String, H::Error> {
    host.verified_read(path, size, reservation)
        .await
        .map(|(hash, _)| hash)
}

#[cfg(test)]
mod tests;
