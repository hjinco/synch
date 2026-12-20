//! Manifest v1. A page contains only ordered records. Its placement and
//! digest belong to the parent, so a moved page keeps its ciphertext.
use super::{
    Digest, FileDigest, Id, KeyVersion, MAX_BLOCK, MAX_BLOCKS, MAX_INDEX_CIPHER, MAX_INLINE,
    MAX_PAGES, MIN_BLOCK, OVERHEAD, PAGE_SIZE, PARTITION_VERSION, decode, encode,
};
use minicbor::bytes::{ByteArray, ByteSlice};
use sha2::{Digest as _, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const FORMAT: u8 = 1;
const RECORD_BYTES: usize = 52;
const DESCRIPTOR_BYTES: usize = 68;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Block {
    pub id: Id,
    pub length: u32,
    pub sha256: Digest,
}

impl Block {
    pub fn file(self) -> FileDigest {
        FileDigest {
            length: self.length.into(),
            sha256: self.sha256,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PageDescriptor {
    pub id: Id,
    pub first_ordinal: u64,
    pub first_offset: u64,
    pub count: u32,
    pub digest: Digest,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Page {
    records: Vec<Block>,
    length: u64,
}

impl Page {
    pub fn new(records: Vec<Block>) -> Result<Self, &'static str> {
        if !(1..=PAGE_SIZE).contains(&records.len()) {
            return Err("Invalid page count");
        }
        let length = validate_blocks(&records)?;
        Ok(Self { records, length })
    }

    pub fn records(&self) -> &[Block] {
        &self.records
    }

    pub fn length(&self) -> u64 {
        self.length
    }

    pub fn encode(&self) -> Vec<u8> {
        let packed = pack_blocks(&self.records);
        encode((FORMAT, <&ByteSlice>::from(packed.as_slice())))
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, &'static str> {
        check_index_size(bytes)?;
        let (format, packed): (u8, &ByteSlice) = decode(bytes)?;
        if format != FORMAT {
            return Err("Unknown page format");
        }
        Self::new(unpack_blocks(packed, PAGE_SIZE)?)
    }

    pub fn digest(&self) -> Digest {
        Sha256::digest(self.encode()).into()
    }

    pub fn descriptor(&self, id: Id, first_ordinal: u64, first_offset: u64) -> PageDescriptor {
        PageDescriptor {
            id,
            first_ordinal,
            first_offset,
            count: self.records.len() as u32,
            digest: self.digest(),
        }
    }

    pub fn check_members(&self, members: &[Id]) -> Result<(), &'static str> {
        check_members(self.records.iter().map(|b| b.id), members)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Members {
    Blocks(Vec<Block>),
    Pages(Vec<PageDescriptor>),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Manifest {
    key_version: KeyVersion,
    file: FileDigest,
    count: u32,
    members: Members,
    // Derived once for role checks against every incoming block.
    page_ids: BTreeSet<Id>,
}

impl Manifest {
    pub fn new(
        key_version: KeyVersion,
        file: FileDigest,
        count: u32,
        members: Members,
    ) -> Result<Self, &'static str> {
        let n = count as usize;
        if !(2..=MAX_BLOCKS).contains(&n) || !possible_length(file.length, n, true) {
            return Err("Impossible manifest size");
        }
        let mut page_ids = BTreeSet::new();
        match &members {
            Members::Blocks(records) if n <= MAX_INLINE && n == records.len() => {
                if validate_blocks(records)? != file.length {
                    return Err("Wrong inline file length");
                }
            }
            Members::Pages(pages) if n > MAX_INLINE && pages.len() == n.div_ceil(PAGE_SIZE) => {
                for (i, p) in pages.iter().enumerate() {
                    let first = i * PAGE_SIZE;
                    let expected = (n - first).min(PAGE_SIZE);
                    let end = pages
                        .get(i + 1)
                        .map_or(file.length, |next| next.first_offset);
                    if !page_ids.insert(p.id)
                        || p.first_ordinal != first as u64
                        || (i == 0 && p.first_offset != 0)
                        || p.count as usize != expected
                        || !end.checked_sub(p.first_offset).is_some_and(|length| {
                            possible_length(length, expected, i + 1 == pages.len())
                        })
                    {
                        return Err("Invalid manifest page coverage");
                    }
                }
            }
            _ => return Err("Invalid manifest layout"),
        }
        Ok(Self {
            key_version,
            file,
            count,
            members,
            page_ids,
        })
    }

    pub fn key_version(&self) -> KeyVersion {
        self.key_version
    }
    pub fn file(&self) -> FileDigest {
        self.file
    }
    pub fn count(&self) -> u32 {
        self.count
    }
    pub fn members(&self) -> &Members {
        &self.members
    }

    pub fn check_members(&self, members: &[Id]) -> Result<(), &'static str> {
        match &self.members {
            Members::Blocks(records) => check_members(records.iter().map(|r| r.id), members),
            Members::Pages(pages) => check_members(pages.iter().map(|p| p.id), members),
        }
    }

    pub fn descriptor(&self, index: usize) -> Result<&PageDescriptor, &'static str> {
        match &self.members {
            Members::Pages(pages) => pages.get(index).ok_or("Invalid page ordinal"),
            _ => Err("Inline manifest has no pages"),
        }
    }

    /// Validate a page at its new position, including a possible change
    /// from final to nonfinal. Check the direct edges separately per parent.
    pub fn check_page(&self, index: usize, page: &Page) -> Result<(), &'static str> {
        let p = self.descriptor(index)?;
        let next = self.descriptor(index + 1).ok();
        if page.records.len() != p.count as usize
            || page
                .records
                .iter()
                .any(|record| self.page_ids.contains(&record.id))
            || page.digest() != p.digest
            || p.first_offset + page.length != next.map_or(self.file.length, |p| p.first_offset)
            || (next.is_some()
                && page
                    .records
                    .last()
                    .is_some_and(|b| b.length < MIN_BLOCK as u32))
        {
            return Err("Page does not match manifest");
        }
        Ok(())
    }

    pub fn encode(&self) -> Vec<u8> {
        let (kind, packed) = match &self.members {
            Members::Blocks(blocks) => (0u8, pack_blocks(blocks)),
            Members::Pages(pages) => (1u8, pack_pages(pages)),
        };
        encode((
            FORMAT,
            PARTITION_VERSION,
            self.key_version.get(),
            self.file.length,
            ByteArray::from(self.file.sha256),
            self.count,
            kind,
            <&ByteSlice>::from(packed.as_slice()),
        ))
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, &'static str> {
        check_index_size(bytes)?;
        type Root<'a> = (u8, u8, u32, u64, ByteArray<32>, u32, u8, &'a ByteSlice);
        let (format, partition, version, length, digest, count, kind, packed): Root =
            decode(bytes)?;
        if format != FORMAT || partition != PARTITION_VERSION {
            return Err("Unknown manifest or partition format");
        }
        let version = KeyVersion::new(version).ok_or("Invalid manifest key version")?;
        let file = FileDigest {
            length,
            sha256: digest.into(),
        };
        let members = match kind {
            0 => Members::Blocks(unpack_blocks(packed, MAX_INLINE)?),
            1 => Members::Pages(unpack_pages(packed)?),
            _ => return Err("Unknown manifest child kind"),
        };
        Self::new(version, file, count, members)
    }
}

fn possible_length(length: u64, count: usize, final_group: bool) -> bool {
    let min = count as u64 * MIN_BLOCK as u64 - if final_group { MIN_BLOCK as u64 - 1 } else { 0 };
    (min..=count as u64 * MAX_BLOCK as u64).contains(&length)
}

fn check_index_size(bytes: &[u8]) -> Result<(), &'static str> {
    (bytes.len() <= MAX_INDEX_CIPHER - OVERHEAD)
        .then_some(())
        .ok_or("Index too large")
}

fn validate_blocks(records: &[Block]) -> Result<u64, &'static str> {
    let mut seen = BTreeMap::new();
    let mut length = 0;
    for (i, block) in records.iter().enumerate() {
        if !possible_length(block.length.into(), 1, i + 1 == records.len()) {
            return Err("Invalid manifest block length");
        }
        if seen.insert(block.id, block).is_some_and(|old| old != block) {
            return Err("Inconsistent repeated block");
        }
        length += u64::from(block.length);
    }
    Ok(length)
}

fn check_members(ids: impl Iterator<Item = Id>, members: &[Id]) -> Result<(), &'static str> {
    let mut expected: BTreeSet<_> = ids.collect();
    if expected.len() != members.len() || !members.iter().all(|id| expected.remove(id)) {
        return Err("Wrong direct manifest members");
    }
    Ok(())
}

fn pack_blocks(blocks: &[Block]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(RECORD_BYTES * blocks.len());
    for block in blocks {
        bytes.extend(block.id.bytes());
        bytes.extend(block.length.to_be_bytes());
        bytes.extend(block.sha256);
    }
    bytes
}

fn unpack_blocks(bytes: &[u8], limit: usize) -> Result<Vec<Block>, &'static str> {
    let (records, trailing) = bytes.as_chunks::<RECORD_BYTES>();
    if records.len() > limit || !trailing.is_empty() {
        return Err("Invalid packed block records");
    }
    records
        .iter()
        .map(|r| {
            Ok(Block {
                id: Id::from_bytes(r[..16].try_into().unwrap())?,
                length: u32::from_be_bytes(r[16..20].try_into().unwrap()),
                sha256: r[20..].try_into().unwrap(),
            })
        })
        .collect()
}

fn pack_pages(pages: &[PageDescriptor]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(DESCRIPTOR_BYTES * pages.len());
    for page in pages {
        bytes.extend(page.id.bytes());
        bytes.extend(page.first_ordinal.to_be_bytes());
        bytes.extend(page.first_offset.to_be_bytes());
        bytes.extend(page.count.to_be_bytes());
        bytes.extend(page.digest);
    }
    bytes
}

fn unpack_pages(bytes: &[u8]) -> Result<Vec<PageDescriptor>, &'static str> {
    let (records, trailing) = bytes.as_chunks::<DESCRIPTOR_BYTES>();
    if records.len() > MAX_PAGES || !trailing.is_empty() {
        return Err("Invalid packed descriptors");
    }
    records
        .iter()
        .map(|p| {
            Ok(PageDescriptor {
                id: Id::from_bytes(p[..16].try_into().unwrap())?,
                first_ordinal: u64::from_be_bytes(p[16..24].try_into().unwrap()),
                first_offset: u64::from_be_bytes(p[24..32].try_into().unwrap()),
                count: u32::from_be_bytes(p[32..36].try_into().unwrap()),
                digest: p[36..].try_into().unwrap(),
            })
        })
        .collect()
}
