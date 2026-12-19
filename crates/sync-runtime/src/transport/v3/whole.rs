//! Existing v2 envelopes addressed by an authenticated v3 revision.
//! The object has one final tag. It is never a sequence of v3 blocks.
use super::*;
use sync_content::{crypto::encrypted_blob_size, v3::FileDigest};

#[derive(Clone, Copy)]
pub struct Whole {
    entry: Id,
    revision: u64,
    root: Id,
    stored: u64,
    expected: Option<[u8; 32]>,
}

impl Whole {
    pub fn new(
        entry: Id,
        revision: u64,
        root: Id,
        stored: u64,
        expected: Option<[u8; 32]>,
    ) -> Result<Self> {
        download::revision_number(revision)?;
        // SP 800-38D limits a single GCM plaintext to 2^39 - 256 bits.
        let overhead = encrypted_blob_size(0) as u64;
        if !(overhead..=overhead + (1 << 36) - 32).contains(&stored) {
            return Err("Invalid legacy envelope length");
        }
        Ok(Self {
            entry,
            revision,
            root,
            stored,
            expected,
        })
    }
    pub fn length(self) -> u64 {
        self.stored - encrypted_blob_size(0) as u64
    }
    pub fn stored(self) -> u64 {
        self.stored
    }
    pub fn root(self) -> Id {
        self.root
    }
    pub fn path(self) -> String {
        format!(
            "/v1/sync/{}",
            download::object_path(self.root, self.entry, self.revision)
        )
    }
    pub fn verifies(self, file: FileDigest) -> bool {
        file.length == self.length() && self.expected.is_none_or(|d| d == file.sha256)
    }
    pub fn fits_buffer(self) -> bool {
        self.length() <= MAX_BLOCK as u64
    }

    pub(super) fn buffered_request(self) -> Result<Request> {
        if !self.fits_buffer() {
            return Err("Bounded legacy read unavailable");
        }
        let mut request = Request::new(
            "GET",
            download::object_path(self.root, self.entry, self.revision),
        );
        request.download_limit = Some(self.stored as usize);
        request.path.push_str(&format!("&maxBytes={}", self.stored));
        Ok(request)
    }

    /// Obsidian buffers the response before returning it. Ask the server to
    /// check the admitted length before opening storage and recheck locally.
    pub(crate) async fn buffered<H: Host>(
        self,
        host: &H,
        hold: crate::memory::Hold,
        admit: impl Fn() -> Result<NegotiatedSession, H::Error> + 'static,
    ) -> Result<H::Bytes, H::Error> {
        let request = self.buffered_request().map_err(H::invalid)?;
        let Reply::Ciphertext(bytes) = request.send_held(host, None, hold, admit).await? else {
            return Err(H::invalid("Missing legacy ciphertext"));
        };
        if bytes.len() as u64 != self.stored || bytes.capacity_bytes() > self.stored {
            return Err(H::invalid("Unexpected legacy ciphertext length"));
        }
        Ok(bytes)
    }
}
