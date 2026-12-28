//! Portable, bounded frames for local storage and explicit export.
//! Decode one segment at a time. No wire type contains a string or collection.
mod startup;
pub(crate) mod stream;
mod validate;
use crate::{ControlState, Event, MAX_RECORDS, Record, State, Trace, VERSION};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::collections::{BTreeMap, VecDeque};
pub use stream::{Signal, Stream};
pub use validate::MAX_PRIORITY;
use validate::{References, checkpoint};

pub const CHUNK_BYTES: usize = 64 * 1024;
pub const STORAGE_BYTES: usize = 32 * 1024 * 1024;
pub const MAX_EXPORT: usize = STORAGE_BYTES + 4 * 1024 * 1024;
pub const MAX_SEGMENTS: usize = 4096;
const REPLAY_PRIORITY_BUDGET: usize = 2_000_000;
const MAGIC: &[u8; 8] = b"SYNCTRCE";
const HEADER: usize = MAGIC.len() + 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Platform {
    Desktop,
    Mobile,
    Cli,
    Test,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Protocol {
    Unknown,
    V2,
    V3,
}

/// Session is a new recording nonce, unrelated to the device or vault.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Manifest {
    pub session: [u8; 16],
    pub engine: u64,
    pub client: [u32; 3],
    pub platform: Platform,
    pub protocol: Protocol,
    pub features: u32,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Segment {
    pub manifest: Manifest,
    pub trace: Trace,
    pub closed: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Error {
    Unsupported(u32),
    Limit,
    Invalid,
    Discontinuity,
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Unsupported(v) => write!(f, "Unsupported trace format {v}"),
            Self::Limit => f.write_str("Trace exceeds size or count limit"),
            Self::Invalid => f.write_str("Invalid or truncated trace"),
            Self::Discontinuity => f.write_str("Inconsistent trace sequence or checkpoint"),
        }
    }
}

impl std::error::Error for Error {}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Checkpoint {
    manifest: Manifest,
    initial: State,
    before: u64,
    end: u64,
    closed: bool,
}

#[derive(Clone, Copy, Serialize, Deserialize)]
struct Step {
    event: Event,
    // Reuse unchanged state, especially for observations of I/O.
    control: Option<ControlState>,
    store_epoch: Option<u64>,
}

fn take<T: DeserializeOwned>(input: &mut &[u8]) -> Result<T> {
    let (value, rest) = postcard::take_from_bytes(input).map_err(|_| Error::Invalid)?;
    *input = rest;
    Ok(value)
}

fn write<T: Serialize>(output: &mut Vec<u8>, value: &T) -> Result<()> {
    *output = postcard::to_extend(value, std::mem::take(output)).map_err(|_| Error::Invalid)?;
    if output.len() > CHUNK_BYTES {
        return Err(Error::Limit);
    }
    Ok(())
}

impl Segment {
    pub fn encode(&self) -> Result<Vec<u8>> {
        let trace = &self.trace;
        trace.validate().map_err(|_| Error::Discontinuity)?;
        checkpoint(trace.initial)?;
        References::default().check(trace)?;
        let mut out = VERSION.to_le_bytes().to_vec();
        write(
            &mut out,
            &Checkpoint {
                manifest: self.manifest,
                initial: trace.initial,
                before: trace.dropped,
                end: trace.end,
                closed: self.closed,
            },
        )?;
        let mut state = trace.initial;
        for record in &trace.records {
            let after = record.after;
            write(
                &mut out,
                &Step {
                    event: record.event,
                    control: (state.control != after.control).then_some(after.control),
                    store_epoch: (state.store_epoch != after.store_epoch)
                        .then_some(after.store_epoch),
                },
            )?;
            state = after;
        }
        Ok(out)
    }

    pub fn decode(mut input: &[u8]) -> Result<Self> {
        if input.len() > CHUNK_BYTES {
            return Err(Error::Limit);
        }
        if input.starts_with(startup::MAGIC) {
            return startup::decode(input);
        }
        let version = read_u32(&mut input)?;
        if version != VERSION {
            return Err(Error::Unsupported(version));
        }
        let h: Checkpoint = take(&mut input)?;
        let count = h.end.checked_sub(h.before).ok_or(Error::Invalid)?;
        if count > MAX_RECORDS as u64 || count > input.len() as u64 {
            return Err(Error::Limit);
        }
        checkpoint(h.initial)?;
        let mut state = h.initial;
        let mut records = VecDeque::with_capacity(count as usize);
        for index in 0..count {
            let step: Step = take(&mut input)?;
            state.control = step.control.unwrap_or(state.control);
            state.store_epoch = step.store_epoch.unwrap_or(state.store_epoch);
            let record = Record {
                seq: h.before + index + 1,
                event: step.event,
                after: state,
            };
            records.push_back(record);
        }
        if !input.is_empty() {
            return Err(Error::Invalid);
        }
        let trace = Trace {
            version,
            dropped: h.before,
            end: h.end,
            initial: h.initial,
            records,
        };
        trace.validate().map_err(|_| Error::Discontinuity)?;
        References::default().check(&trace)?;
        Ok(Self {
            manifest: h.manifest,
            trace,
            closed: h.closed,
        })
    }
}

fn read_u32(input: &mut &[u8]) -> Result<u32> {
    let (bytes, rest) = input.split_first_chunk::<4>().ok_or(Error::Invalid)?;
    *input = rest;
    Ok(u32::from_le_bytes(*bytes))
}

pub struct Archive(Vec<u8>);

impl Default for Archive {
    fn default() -> Self {
        let mut bytes = MAGIC.to_vec();
        bytes.extend_from_slice(&VERSION.to_le_bytes());
        bytes.extend_from_slice(&0u32.to_le_bytes());
        Self(bytes)
    }
}

impl Archive {
    pub fn append(&mut self, bytes: &[u8], durable: bool) -> Result<()> {
        let count = u32::from_le_bytes(self.0[12..HEADER].try_into().unwrap());
        if count as usize >= MAX_SEGMENTS
            || bytes.len() > CHUNK_BYTES
            || self.0.len() + bytes.len() + 5 > MAX_EXPORT
        {
            return Err(Error::Limit);
        }
        self.0[12..HEADER].copy_from_slice(&(count + 1).to_le_bytes());
        self.0.push(u8::from(durable));
        self.0
            .extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        self.0.extend_from_slice(bytes);
        Ok(())
    }

    pub fn finish(self) -> Result<Vec<u8>> {
        walk(&self.0, |_, _| {})?;
        Ok(self.0)
    }
}

/// Validate a full archive before using any part as replay evidence.
/// Independent sessions may interleave. A higher start is an explicit gap.
pub fn visit(input: &[u8], consume: impl FnMut(Segment, bool)) -> Result<()> {
    walk(input, |_, _| {})?;
    walk(input, consume)
}

fn walk(mut input: &[u8], mut consume: impl FnMut(Segment, bool)) -> Result<()> {
    if input.len() > MAX_EXPORT {
        return Err(Error::Limit);
    }
    input = input.strip_prefix(MAGIC).ok_or(Error::Invalid)?;
    let version = read_u32(&mut input)?;
    if version != VERSION {
        return Err(Error::Unsupported(version));
    }
    let count = read_u32(&mut input)?;
    if count as usize > MAX_SEGMENTS {
        return Err(Error::Limit);
    }
    let mut budget = REPLAY_PRIORITY_BUDGET;
    let mut sessions = BTreeMap::new();
    let mut references = BTreeMap::<_, References>::new();
    for _ in 0..count {
        let durable = take::<bool>(&mut input)?;
        let len = read_u32(&mut input)? as usize;
        let (bytes, remaining) = input.split_at_checked(len).ok_or(Error::Invalid)?;
        input = remaining;
        let segment = Segment::decode(bytes)?;
        let t = &segment.trace;
        validate::charge(t, &mut budget)?;
        let id = segment.manifest;
        let last = t.records.back().map_or(t.initial, |record| record.after);
        if let Some((previous, end, state, closed, saved)) =
            sessions.insert(id.session, (id, t.end, last, segment.closed, durable))
            && (closed
                || end > t.dropped
                || end == t.dropped && t.initial != state
                || !saved && durable
                || previous != id)
        {
            return Err(Error::Discontinuity);
        }
        references.entry(id.session).or_default().check(t)?;
        consume(segment, durable);
    }
    if !input.is_empty() {
        return Err(Error::Invalid);
    }
    Ok(())
}
