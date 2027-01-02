//! A closed, observation-only frame that the host can seal before the
//! WebAssembly module exists. No host-defined strings or arbitrary payload.
use super::*;
use crate::{HostEvent, Startup};

pub(super) const MAGIC: &[u8; 4] = b"SYNB";
const HEADER: usize = 38;
const MAX: usize = 16;

pub(super) fn decode(input: &[u8]) -> Result<Segment> {
    let Some((header, events)) = input.split_first_chunk::<HEADER>() else {
        return Err(Error::Invalid);
    };
    let version = u32::from_le_bytes(header[4..8].try_into().unwrap());
    if version != VERSION {
        return Err(Error::Unsupported(version));
    }
    let platform = match header[36] {
        0 => Platform::Desktop,
        1 => Platform::Mobile,
        _ => return Err(Error::Invalid),
    };
    if events.is_empty() || events.len() > MAX || events.len() != usize::from(header[37]) {
        return Err(Error::Invalid);
    }
    let manifest = Manifest {
        session: header[8..24].try_into().unwrap(),
        engine: 0,
        client: std::array::from_fn(|i| {
            u32::from_le_bytes(header[24 + 4 * i..28 + 4 * i].try_into().unwrap())
        }),
        platform,
        protocol: Protocol::Unknown,
        features: 0,
    };
    let initial = State::default();
    let mut records = VecDeque::new();
    for &tag in events {
        let stage = match tag {
            0 => Startup::Opening,
            1 => Startup::EngineFailed,
            2 => Startup::StoreFailed,
            3 => Startup::Recovering,
            4 => Startup::RecoveryFailed,
            5 => Startup::Ready,
            6 => Startup::RecordingResumed,
            _ => return Err(Error::Invalid),
        };
        records.push_back(Record {
            seq: records.len() as u64 + 1,
            event: Event::Host(HostEvent::Startup(stage)),
            after: initial,
        });
    }
    Ok(Segment {
        manifest,
        closed: true,
        trace: Trace {
            version,
            initial,
            dropped: 0,
            end: records.len() as u64,
            records,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn host_only_startup_is_bounded_and_cannot_inject_other_events() {
        let mut bytes = [0; 40];
        bytes[..4].copy_from_slice(MAGIC);
        bytes[4..8].copy_from_slice(&VERSION.to_le_bytes());
        bytes[24..28].copy_from_slice(&257u32.to_le_bytes());
        bytes[36..].copy_from_slice(&[1, 2, 0, 1]);
        let mut archive = Archive::default();
        archive.append(&bytes, true).unwrap();
        visit(&archive.finish().unwrap(), |frame, _| {
            assert_eq!(frame.manifest.platform, Platform::Mobile);
            assert_eq!(frame.manifest.client, [257, 0, 0]);
            assert_eq!(frame.trace.end, 2);
            assert!(frame.closed);
            assert!(matches!(
                frame.trace.records[1].event,
                Event::Host(HostEvent::Startup(Startup::EngineFailed))
            ));
        })
        .unwrap();
        for prefix in 0..bytes.len() {
            assert!(Segment::decode(&bytes[..prefix]).is_err());
        }
        for (i, value) in [(4, 0), (36, 2), (37, 1), (39, 7)] {
            let mut bad = bytes;
            bad[i] = value;
            assert!(Segment::decode(&bad).is_err());
        }
    }
}
