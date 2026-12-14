//! Optional streaming ports. A whole-buffer reader cannot implement these by
//! slicing a file after loading it. Blocking hosts drive a pass on an I/O worker.

/// An open snapshot, with a forward-only cursor. Bytes are provisional until
/// EOF, the declared length and the final identity check all agree.
pub trait SequentialSource {
    type Error;

    fn length(&self) -> u64;
    fn check_identity(&self) -> Result<(), Self::Error>;
    /// Reject empty buffers. Short reads are allowed and zero means EOF.
    fn read_next(&mut self, buffer: &mut [u8]) -> Result<usize, Self::Error>;
    fn changed() -> Self::Error;
    fn invalid(message: &str) -> Self::Error;
}

/// Additional capability for local block reuse. Read the complete range from
/// the same snapshot without moving the sequential cursor. Discard the buffer
/// on any error and verify the requested block's digest before using it.
pub trait RangeSource: SequentialSource {
    fn read_range(&mut self, offset: u64, buffer: &mut [u8]) -> Result<(), Self::Error>;
}

/// Scan from the start with caller-owned scratch space. Keep the snapshot
/// open for later range reads and a final identity check before publication.
/// Probe for growth even on empty files or exact multiples of the window.
/// Discard the provisional result and the cursor on failure.
pub fn read_chunks<S: SequentialSource>(
    source: &mut S,
    buffer: &mut [u8],
    mut consume: impl FnMut(&[u8]) -> Result<(), S::Error>,
) -> Result<u64, S::Error> {
    if buffer.is_empty() {
        return Err(S::invalid("Empty read buffer"));
    }
    let length = source.length();
    if length > sync_platform::MAX_SAFE_INTEGER {
        return Err(S::invalid("Invalid source length"));
    }
    let mut remaining = length;
    loop {
        let limit = (remaining + 1).min(buffer.len() as u64) as usize;
        let n = source.read_next(&mut buffer[..limit])?;
        if n > limit {
            return Err(S::invalid("Read exceeded the supplied buffer"));
        }
        if n == 0 {
            if remaining != 0 {
                return Err(S::changed());
            }
            source.check_identity()?;
            return Ok(length);
        }
        remaining = remaining.checked_sub(n as u64).ok_or_else(S::changed)?;
        consume(&buffer[..n])?;
    }
}

#[cfg(test)]
mod tests;
