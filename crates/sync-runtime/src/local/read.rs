//! Reserve memory before reading. Keep event reservations across retries.
pub async fn hash_listed<R, E>(
    size: f64,
    reserve: impl AsyncFnOnce(f64) -> Result<R, E>,
    hash: impl AsyncFnOnce() -> Result<String, E>,
) -> Result<String, E> {
    let _reservation = reserve(size).await?;
    hash().await
}

#[cfg(test)]
mod tests;
