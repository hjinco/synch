use crate::{
    Expected, Writer,
    compare::matches_expected,
    staging::{BufferedWrite, StagedWrite},
};
use sync_content::blob::VerifiedContent;
use sync_rules::{LocalTime, PathClass};

pub(super) fn buffered_download<'a, W: Writer>(
    writer: &'a W,
    path: &'a str,
    content: &'a VerifiedContent<W::Bytes>,
) -> impl StagedWrite<Error = W::Error> + 'a {
    BufferedWrite {
        content,
        create: async move |bytes: &'a W::Bytes, operation: &str| {
            create_with(writer, path, bytes, operation, Fallback::ByExtension).await
        },
        overwrite: async move |bytes: &'a W::Bytes| write(writer, path, bytes).await,
    }
}

/// Reject reserved paths and host-specific exclusions before any mutation.
pub fn writable<W: Writer>(io: &W, path: &str) -> Result<(), W::Error> {
    if sync_rules::classify(path, "") == PathClass::ReservedNeverSync || io.protected(path)? {
        return Err(W::invalid(&format!(
            "Refusing to modify reserved vault path: {path}"
        )));
    }
    Ok(())
}

/// Validate the destination before creating missing parents in order.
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

/// Use the host text writer for valid Markdown and preserve other bytes as-is.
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

/// Bypass Markdown text handling while retaining path protection.
pub async fn binary<W: Writer>(io: &W, path: &str, bytes: &W::Bytes) -> Result<(), W::Error> {
    parents(io, path).await?;
    io.binary(path, bytes).await
}

/// Create a byte-for-byte copy. A declined conditional create is final.
pub async fn create<W: Writer>(
    io: &W,
    path: &str,
    bytes: &W::Bytes,
    operation: &str,
) -> Result<bool, W::Error> {
    create_with(io, path, bytes, operation, Fallback::Binary).await
}

// Only downloads opt into Markdown handling on hosts without atomic create.
enum Fallback {
    Binary,
    ByExtension,
}

async fn create_with<W: Writer>(
    io: &W,
    path: &str,
    bytes: &W::Bytes,
    operation: &str,
    fallback: Fallback,
) -> Result<bool, W::Error> {
    parents(io, path).await?;
    if let Some(created) = io.create(path, bytes, operation).await? {
        return Ok(created);
    }
    if io.exists(path).await? {
        return Ok(false);
    }
    match fallback {
        Fallback::Binary => io.binary(path, bytes).await?,
        Fallback::ByExtension => write_contents(io, path, bytes).await?,
    }
    Ok(true)
}

/// Replace matching text, using a snapshot check when the host has no
/// conditional primitive. That fallback cannot make the compare and write atomic.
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
    if !matches_expected::<W>(expected, &current) {
        return Ok(false);
    }
    io.text(path, &text).await?;
    Ok(true)
}

pub async fn rename<W: Writer>(io: &W, from: &str, to: &str) -> Result<(), W::Error> {
    rename_if(io, from, to, async || Ok(true)).await.map(drop)
}

/// Run the caller's final snapshot check after any asynchronous preparation.
pub async fn rename_if<W: Writer>(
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

/// Check the snapshot after confirming the destination still exists.
pub async fn remove_if<W: Writer>(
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
    for candidate in sync_rules::conflict_copy_names(path, at) {
        if !io.exists(&candidate).await? && create(io, &candidate, &bytes, operation).await? {
            return Ok(candidate);
        }
    }
    unreachable!("conflict copy candidates are unbounded")
}

#[cfg(test)]
mod tests;
