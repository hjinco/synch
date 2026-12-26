//! Bounded direct-block batches. The wire contains public object identifiers,
//! digests of ciphertext and ciphertext only. Order is not an acknowledgement.
use super::{Bytes, Id, OVERHEAD, Request, Result, Value, download::revision_number};
use crate::realtime::BlockBatch;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, HashSet};
use sync_content::v3::Digest;
use sync_platform::MAX_SAFE_INTEGER;
use sync_resources::memory::ResourceProfile;

/// Shared framing in addition to each item's individual cost.
pub const HEADER: usize = 6;
const DESCRIPTOR: usize = 108;
const RECORD: usize = 8;
const MAX_CODE: usize = 128;
const INVALID: &str = "Invalid direct block batch";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Direction {
    Put,
    Get,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    direction: Direction,
    items: usize,
    item_bytes: usize,
    frame: usize,
}

impl Limits {
    pub fn new(direction: Direction, server: BlockBatch, profile: ResourceProfile) -> Self {
        let frame = match profile {
            ResourceProfile::ObsidianMobile => 512 * 1024,
            _ => 1024 * 1024,
        };
        Self {
            direction,
            items: ResourceProfile::MAX_BATCH_ITEMS.min(server.max_items),
            item_bytes: server
                .max_item_cipher_bytes
                .min(BlockBatch::MAX_ITEM_CIPHER_BYTES),
            frame,
        }
    }

    pub fn max_items(self) -> usize {
        self.items
    }

    pub fn payload_limit(self) -> usize {
        self.frame - HEADER
    }

    /// Include framing in the limit even for empty files. A short body can
    /// be replaced by a longer error code in a successful GET response.
    pub fn cost(self, bytes: usize) -> Option<usize> {
        if !(OVERHEAD..=self.item_bytes).contains(&bytes) {
            return None;
        }
        Some(match self.direction {
            Direction::Put => DESCRIPTOR + bytes,
            Direction::Get => RECORD + bytes.max(MAX_CODE),
        })
    }

    fn length(
        self,
        direction: Direction,
        sizes: impl ExactSizeIterator<Item = usize>,
    ) -> Result<usize> {
        if self.direction != direction || !(2..=self.items).contains(&sizes.len()) {
            return Err(INVALID);
        }
        let mut length = HEADER;
        for size in sizes {
            length += self.cost(size).ok_or(INVALID)?;
            if length > self.frame {
                return Err(INVALID);
            }
        }
        Ok(length)
    }
}

#[derive(Clone, Copy)]
pub struct Put {
    pub transfer: Id,
    pub mutation: Id,
    pub entry: Id,
    pub root: Id,
    pub base: u64,
    pub checksum: Digest,
}

pub fn put<B: Bytes>(limits: Limits, items: &[(Put, &B)]) -> Result<(Request, B)> {
    let length = limits.length(Direction::Put, items.iter().map(|(_, body)| body.len()))?;
    let mut header = Vec::with_capacity(HEADER + DESCRIPTOR * items.len());
    header.extend_from_slice(b"SBT2");
    header.extend_from_slice(&(items.len() as u16).to_be_bytes());
    let mut seen: [HashSet<Id>; 4] = Default::default();
    let mut parts = Vec::with_capacity(items.len());
    for (item, body) in items {
        if item.base >= MAX_SAFE_INTEGER {
            return Err(INVALID);
        }
        for (column, id) in
            seen.iter_mut()
                .zip([item.transfer, item.mutation, item.entry, item.root])
        {
            if !column.insert(id) {
                return Err(INVALID);
            }
            header.extend_from_slice(&id.bytes());
        }
        header.extend_from_slice(&item.base.to_be_bytes());
        header.extend_from_slice(&(body.len() as u32).to_be_bytes());
        header.extend_from_slice(&item.checksum);
        parts.push(*body);
    }
    let mut request = Request::new("PUT", "transfers/batch".into());
    request
        .headers
        .insert("content-type", "application/octet-stream".into());
    request.upload = Some(length);
    Ok((request, B::frame(&header, &parts)))
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Sealed,
    Pending,
    Receipt,
    Rejected(String),
    NotAttempted,
}

fn valid_code(code: &str) -> bool {
    (1..=MAX_CODE).contains(&code.len())
        && code
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PutResult {
    transfer_id: Id,
    mutation_id: Id,
    #[serde(flatten)]
    result: Status,
}

#[derive(Deserialize)]
#[serde(
    tag = "status",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
enum Status {
    Sealed { expires_at: u64 },
    Pending { expires_at: u64 },
    Receipt { revision: u64, cursor: u64 },
    Rejected { code: String },
    NotAttempted,
}

/// A receipt is only a hint to replay the identity-bound commit. Never
/// change the local base or cursor from an HTTP response.
pub fn outcomes(items: &[Put], reply: Value) -> Result<Vec<Outcome>> {
    let Value::Object(mut reply) = reply else {
        return Err(INVALID);
    };
    let Some(Value::Array(results)) = reply.remove("results") else {
        return Err(INVALID);
    };
    if results.len() != items.len() || !(2..=BlockBatch::MAX_ITEMS).contains(&items.len()) {
        return Err(INVALID);
    }
    let mut by_id = HashMap::new();
    for value in results {
        let item: PutResult = serde_json::from_value(value).map_err(|_| INVALID)?;
        if by_id
            .insert((item.transfer_id, item.mutation_id), item.result)
            .is_some()
        {
            return Err(INVALID);
        }
    }
    let valid = |n| (1..=MAX_SAFE_INTEGER).contains(&n);
    items
        .iter()
        .map(|item| {
            match by_id
                .remove(&(item.transfer, item.mutation))
                .ok_or(INVALID)?
            {
                Status::Sealed { expires_at } if valid(expires_at) => Ok(Outcome::Sealed),
                Status::Pending { expires_at } if valid(expires_at) => Ok(Outcome::Pending),
                Status::Receipt { revision, cursor }
                    if valid(cursor)
                        && valid(revision)
                        && revision.checked_sub(1) == Some(item.base) =>
                {
                    Ok(Outcome::Receipt)
                }
                Status::Rejected { code } if valid_code(&code) => Ok(Outcome::Rejected(code)),
                Status::NotAttempted => Ok(Outcome::NotAttempted),
                _ => Err(INVALID),
            }
        })
        .collect()
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Get {
    pub root_id: Id,
    pub entry_id: Id,
    pub revision: u64,
    #[serde(skip)]
    pub cipher_bytes: usize,
}

pub fn get(limits: Limits, items: &[Get]) -> Result<Request> {
    let limit = limits.length(Direction::Get, items.iter().map(|item| item.cipher_bytes))?;
    for item in items {
        revision_number(item.revision)?;
    }
    Request::new("POST", "roots/batch".into())
        .json(json!({ "items": items }))
        .download(limit)
}

fn read<const N: usize>(frame: &impl Bytes, offset: &mut usize) -> Result<[u8; N]> {
    if frame.len().saturating_sub(*offset) < N {
        return Err(INVALID);
    }
    let mut bytes = [0; N];
    frame.read(*offset, &mut bytes);
    *offset += N;
    Ok(bytes)
}

/// Validate the entire frame before copying any payload. Keep the ciphertext
/// in host buffers and release the full response as soon as it is split.
pub fn blocks<B: Bytes>(
    limits: Limits,
    items: &[Get],
    frame: &B,
) -> Result<Vec<Result<B, String>>> {
    let limit = limits.length(Direction::Get, items.iter().map(|item| item.cipher_bytes))?;
    let mut offset = 0;
    if frame.len() > limit
        || read::<4>(frame, &mut offset)? != *b"SGB1"
        || u16::from_be_bytes(read(frame, &mut offset)?) as usize != items.len()
    {
        return Err(INVALID);
    }
    let mut records = vec![None; items.len()];
    for _ in items {
        let index = u16::from_be_bytes(read(frame, &mut offset)?) as usize;
        let code_len = u16::from_be_bytes(read(frame, &mut offset)?) as usize;
        let size = u32::from_be_bytes(read(frame, &mut offset)?) as usize;
        let slot = records.get_mut(index).ok_or(INVALID)?;
        if slot.is_some() {
            return Err(INVALID);
        }
        *slot = Some(match (code_len, size) {
            (0, n) if n == items[index].cipher_bytes && n <= frame.len() - offset => {
                let start = offset;
                offset += n;
                Ok((start, n))
            }
            (1..=MAX_CODE, 0) if code_len <= frame.len() - offset => {
                let mut bytes = vec![0; code_len];
                frame.read(offset, &mut bytes);
                offset += code_len;
                let code = String::from_utf8(bytes).map_err(|_| INVALID)?;
                if !valid_code(&code) {
                    return Err(INVALID);
                }
                Err(code)
            }
            _ => return Err(INVALID),
        });
    }
    if offset != frame.len() {
        return Err(INVALID);
    }
    records
        .into_iter()
        .map(|slot| {
            Ok(slot
                .ok_or(INVALID)?
                .map(|(start, length)| frame.copy_range(start, length)))
        })
        .collect()
}

#[cfg(test)]
mod tests;
