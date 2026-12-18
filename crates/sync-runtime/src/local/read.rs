//! Reserve memory before reading. Keep event reservations across retries.
pub async fn hash_listed<R, E>(
    size: f64,
    reserve: impl AsyncFnOnce(f64) -> Result<R, E>,
    hash: impl AsyncFnOnce(&R) -> Result<String, E>,
) -> Result<String, E> {
    let reservation = reserve(size).await?;
    hash(&reservation).await
}

#[cfg(test)]
mod tests;
