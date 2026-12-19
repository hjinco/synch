//! Vault mutation policy. The host owns file buffers, text decoding and atomic
//! filesystem operations. A declined conditional write must never fall through
//! to an unconditional write.
use crate::rules::{self, LocalTime, PathClass};
use sync_platform::Bytes;

mod content;
mod install;
pub mod staging;
pub use content::{VaultContent, merge_working_bytes};
pub(crate) use install::{Buffered, ContentInstaller};
pub use install::{Publish, StagedWrite};

pub enum Expected<'a, B, T> {
    Bytes(&'a B),
    Text(&'a T),
}

#[allow(async_fn_in_trait)]
pub trait Writer {
    type Error;
    type Bytes: Bytes;
    type Text: PartialEq;
    fn invalid(message: &str) -> Self::Error;
    fn protected(&self, path: &str) -> Result<bool, Self::Error>;
    /// Strict UTF-8, preserving an initial BOM and all line endings.
    fn decode(bytes: &Self::Bytes) -> Option<Self::Text>;
    async fn exists(&self, path: &str) -> Result<bool, Self::Error>;
    async fn mkdir(&self, path: &str) -> Result<(), Self::Error>;
    async fn read(&self, path: &str) -> Result<Self::Bytes, Self::Error>;
    /// Prepare a verified download without changing the destination. Hosts
    /// with whole-buffer APIs defer the write until publication.
    async fn stage_verified<'a>(
        &'a self,
        path: &'a str,
        content: &'a crate::blob::VerifiedContent<Self::Bytes>,
    ) -> Result<impl StagedWrite<Error = Self::Error> + 'a, Self::Error>
    where
        Self: Sized,
    {
        Ok(buffered_download(self, path, content))
    }
    async fn binary(&self, path: &str, bytes: &Self::Bytes) -> Result<(), Self::Error>;
    async fn text(&self, path: &str, text: &Self::Text) -> Result<(), Self::Error>;
    async fn rename(&self, from: &str, to: &str) -> Result<(), Self::Error>;
    async fn remove(&self, path: &str) -> Result<(), Self::Error>;
    /// None means this host lacks the conditional primitive. Some(false) is a collision.
    async fn create(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
    ) -> Result<Option<bool>, Self::Error>;
    async fn replace(
        &self,
        path: &str,
        expected: &Expected<'_, Self::Bytes, Self::Text>,
        text: &Self::Text,
    ) -> Result<Option<bool>, Self::Error>;
    /// Hosts with non-cancellable writes carry the hold until settlement.
    async fn create_held(
        &self,
        path: &str,
        bytes: &Self::Bytes,
        operation: &str,
        _hold: crate::memory::Hold,
    ) -> Result<Option<bool>, Self::Error> {
        self.create(path, bytes, operation).await
    }
    /// Binary settings (e.g. theme assets) require a recoverable capture.
    async fn replace_config_held(
        &self,
        _path: &str,
        _expected: &str,
        _bytes: &Self::Bytes,
        _operation: &str,
        _source_limit: u32,
        _hold: crate::memory::Hold,
    ) -> Result<Option<bool>, Self::Error> {
        Ok(None)
    }
    async fn replace_held(
        &self,
        path: &str,
        expected: &Expected<'_, Self::Bytes, Self::Text>,
        text: &Self::Text,
        _hold: crate::memory::Hold,
    ) -> Result<Option<bool>, Self::Error> {
        self.replace(path, expected, text).await
    }
}

pub(crate) fn buffered_download<'a, W: Writer>(
    writer: &'a W,
    path: &'a str,
    content: &'a crate::blob::VerifiedContent<W::Bytes>,
) -> impl StagedWrite<Error = W::Error> + 'a {
    Buffered {
        content,
        create: async move |bytes: &'a W::Bytes, operation: &str| {
            create_download(writer, path, bytes, operation).await
        },
        overwrite: async move |bytes: &'a W::Bytes| write(writer, path, bytes).await,
    }
}

pub fn writable<W: Writer>(io: &W, path: &str) -> Result<(), W::Error> {
    if rules::classify(path, "") == PathClass::ReservedNeverSync || io.protected(path)? {
        return Err(W::invalid(&format!(
            "Refusing to modify reserved vault path: {path}"
        )));
    }
    Ok(())
}

pub async fn parents<W: Writer>(io: &W, path: &str) -> Result<(), W::Error> {
    writable(io, path)?;
    let Some((parent, _)) = path.rsplit_once('/') else {
        return Ok(());
    };
    let mut current = String::new();
    for part in parent.split('/').filter(|s| !s.is_empty()) {
        if !current.is_empty() {
            current.push('/')
        }
        current.push_str(part);
        if !io.exists(&current).await? {
            io.mkdir(&current).await?;
        }
    }
    Ok(())
}

pub async fn write<W: Writer>(io: &W, path: &str, bytes: &W::Bytes) -> Result<(), W::Error> {
    parents(io, path).await?;
    write_contents(io, path, bytes).await
}

async fn write_contents<W: Writer>(io: &W, path: &str, bytes: &W::Bytes) -> Result<(), W::Error> {
    // Initial writes historically accept even a bare ".md" suffix. Conditional
    // replacement requires a nonempty filename stem and a verified source.
    if path
        .as_bytes()
        .last_chunk::<3>()
        .is_some_and(|ext| ext.eq_ignore_ascii_case(b".md"))
        && let Some(text) = W::decode(bytes)
    {
        return io.text(path, &text).await;
    }
    io.binary(path, bytes).await
}

pub async fn binary<W: Writer>(io: &W, path: &str, bytes: &W::Bytes) -> Result<(), W::Error> {
    parents(io, path).await?;
    io.binary(path, bytes).await
}

pub async fn create<W: Writer>(
    io: &W,
    path: &str,
    bytes: &W::Bytes,
    operation: &str,
) -> Result<bool, W::Error> {
    create_with(io, path, bytes, operation, async || {
        io.binary(path, bytes).await
    })
    .await
}

async fn create_download<W: Writer>(
    io: &W,
    path: &str,
    bytes: &W::Bytes,
    operation: &str,
) -> Result<bool, W::Error> {
    create_with(io, path, bytes, operation, async || {
        write_contents(io, path, bytes).await
    })
    .await
}

async fn create_with<W: Writer>(
    io: &W,
    path: &str,
    bytes: &W::Bytes,
    operation: &str,
    fallback: impl AsyncFnOnce() -> Result<(), W::Error>,
) -> Result<bool, W::Error> {
    parents(io, path).await?;
    if let Some(created) = io.create(path, bytes, operation).await? {
        return Ok(created);
    }
    if io.exists(path).await? {
        return Ok(false);
    }
    fallback().await?;
    Ok(true)
}

fn valid_utf8(bytes: &impl Bytes) -> bool {
    let mut buffer = [0; 8192];
    let mut offset = 0;
    while offset < bytes.len() {
        let count = buffer.len().min(bytes.len() - offset);
        bytes.read(offset, &mut buffer[..count]);
        match std::str::from_utf8(&buffer[..count]) {
            Ok(_) => offset += count,
            // Read an incomplete code point again with the following window.
            Err(error) if error.error_len().is_none() && offset + count < bytes.len() => {
                offset += error.valid_up_to();
            }
            Err(_) => return false,
        }
    }
    true
}

pub(crate) fn can_replace_text<H: VaultContent>(
    host: &H,
    path: &str,
    source: &H::Bytes,
    replacement: &H::Bytes,
) -> Result<bool, H::Error> {
    Ok(host.comparable(source, path)? && valid_utf8(replacement))
}

pub async fn replace<W: Writer>(
    io: &W,
    path: &str,
    expected: Expected<'_, W::Bytes, W::Text>,
    bytes: &W::Bytes,
) -> Result<bool, W::Error> {
    writable(io, path)?;
    let text =
        W::decode(bytes).ok_or_else(|| W::invalid("A prepared text merge must be valid UTF-8."))?;
    if let Some(replaced) = io.replace(path, &expected, &text).await? {
        return Ok(replaced);
    }
    if !io.exists(path).await? {
        return Ok(false);
    }
    let current = io.read(path).await?;
    let matches = match expected {
        Expected::Text(old) => W::decode(&current).as_ref() == Some(old),
        Expected::Bytes(old) => {
            old.len() == current.len() && matching_end(old, &current, 0) == old.len()
        }
    };
    if !matches {
        return Ok(false);
    }
    io.text(path, &text).await?;
    Ok(true)
}

pub async fn rename<W: Writer>(io: &W, from: &str, to: &str) -> Result<(), W::Error> {
    rename_if(io, from, to, async || Ok(true)).await.map(drop)
}

// Run the caller's final snapshot check after any asynchronous preparation.
pub(crate) async fn rename_if<W: Writer>(
    io: &W,
    from: &str,
    to: &str,
    check: impl AsyncFnOnce() -> Result<bool, W::Error>,
) -> Result<bool, W::Error> {
    writable(io, from)?;
    parents(io, to).await?;
    if !check().await? {
        return Ok(false);
    }
    io.rename(from, to).await?;
    Ok(true)
}

/// A spelling change targets an existing directory entry. Creating parents
/// here could create a second directory with the requested spelling.
pub async fn respell<W: Writer>(io: &W, from: &str, to: &str) -> Result<(), W::Error> {
    writable(io, from)?;
    writable(io, to)?;
    io.rename(from, to).await
}

pub async fn remove<W: Writer>(io: &W, path: &str) -> Result<bool, W::Error> {
    remove_if(io, path, async || Ok(true)).await
}

pub(crate) async fn remove_if<W: Writer>(
    io: &W,
    path: &str,
    check: impl AsyncFnOnce() -> Result<bool, W::Error>,
) -> Result<bool, W::Error> {
    if path.is_empty() {
        return Ok(false);
    }
    writable(io, path)?;
    if !io.exists(path).await? || !check().await? {
        return Ok(false);
    }
    io.remove(path).await?;
    Ok(true)
}

/// Keep the same source bytes if another writer claims a candidate during the copy.
pub async fn conflict_copy<W: Writer>(
    io: &W,
    path: &str,
    at: LocalTime,
    operation: &str,
    read: impl AsyncFnOnce() -> Result<W::Bytes, W::Error>,
) -> Result<String, W::Error> {
    let bytes = read().await?;
    for candidate in rules::conflict_copy_names(path, at) {
        if !io.exists(&candidate).await? && create(io, &candidate, &bytes, operation).await? {
            return Ok(candidate);
        }
    }
    unreachable!("conflict copy candidates are unbounded")
}

/// Journal payloads can exceed the WASM heap. Compare bounded windows of the
/// host buffers without retaining another copy of any file.
pub(crate) fn matching_end(a: &impl Bytes, b: &impl Bytes, mut offset: usize) -> usize {
    let end = a.len().min(b.len());
    let (mut left, mut right) = ([0; 8192], [0; 8192]);
    while offset < end {
        let count = (end - offset).min(left.len());
        a.read(offset, &mut left[..count]);
        b.read(offset, &mut right[..count]);
        if let Some(i) = left[..count].iter().zip(&right).position(|(x, y)| x != y) {
            return offset + i;
        }
        offset += count;
    }
    offset
}

#[cfg(test)]
mod tests;
