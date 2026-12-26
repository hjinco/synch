//! Transport demand counts wire bytes, separately from buffer allocations.
//! A retry keeps one charge. A detached host keeps the in-flight state until
//! the last clone of its stage permit goes away.
use super::Hold;
use std::{
    cell::{Cell, RefCell},
    rc::{Rc, Weak},
};
use sync_platform::reply::Reply;
use sync_scheduler::ready::Session;

#[derive(Default, Debug, Clone, Copy, PartialEq, Eq)]
pub struct TransportUsage {
    pub queued: u64,
    pub in_flight: u64,
    /// Manifest GETs from admission through ordered assembly. This
    /// overlaps wire demand and is never an additional memory charge.
    pub download_window: u64,
}

/// A soft scheduling slot, independent of the required memory grant.
#[must_use]
#[derive(Default)]
pub struct BlockSlot {
    reservation: Option<(Transport, u64)>,
}

impl Drop for BlockSlot {
    fn drop(&mut self) {
        if let Some((ledger, bytes)) = &self.reservation {
            ledger.update(|u| u.download_window -= bytes);
        }
    }
}

#[derive(Clone, Default)]
pub(super) struct Transport(Rc<Cell<TransportUsage>>);

impl Transport {
    pub fn usage(&self) -> TransportUsage {
        self.0.get()
    }

    pub fn download_slot(&self, bytes: u64) -> Option<BlockSlot> {
        let mut usage = self.usage();
        usage.download_window = usage.download_window.checked_add(bytes)?;
        self.0.set(usage);
        Some(BlockSlot {
            reservation: Some((self.clone(), bytes)),
        })
    }

    fn update(&self, f: impl FnOnce(&mut TransportUsage)) {
        let mut usage = self.usage();
        f(&mut usage);
        self.0.set(usage);
    }
}

/// One contribution to a direct-block request. Reserve room for the
/// complete header on each grant until the group has been selected.
pub struct BatchMember {
    transport: Transport,
    scope: (Session, u64),
    queued: u64,
    header: u64,
    buffers: Hold,
}

impl BatchMember {
    pub(super) fn new(
        transport: Transport,
        scope: (Session, u64),
        cost: u64,
        header: u64,
        buffers: Hold,
    ) -> Self {
        transport.update(|u| u.queued += cost);
        Self {
            transport,
            scope,
            queued: cost,
            header,
            buffers,
        }
    }

    fn dequeue(&mut self) {
        if self.queued != 0 {
            self.transport.update(|u| u.queued -= self.queued);
            self.queued = 0;
        }
    }
}

impl Drop for BatchMember {
    fn drop(&mut self) {
        self.dequeue();
    }
}

struct Body {
    transport: Transport,
    bytes: u64,
    sending: Cell<bool>,
    payload: Hold,
}

impl Drop for Body {
    fn drop(&mut self) {
        if !self.sending.get() {
            self.transport.update(|u| u.queued -= self.bytes);
        }
    }
}

// The host may keep the permit after returning the response. It owns
// this flight, but never the registration for the next request.
struct Flight {
    transport: Transport,
    bytes: u64,
    request: Weak<Body>,
    _payload: Hold,
    returned: Rc<Reply<()>>,
}

impl Drop for Flight {
    fn drop(&mut self) {
        let request = self.request.upgrade();
        self.transport.update(|u| {
            u.in_flight -= self.bytes;
            if let Some(body) = request.as_ref() {
                body.sending.set(false);
                u.queued += self.bytes;
            }
        });
        drop(request);
        self.returned.settle(());
    }
}

#[derive(Default)]
pub(super) struct Ticket {
    request: RefCell<Weak<Body>>,
    returned: RefCell<Weak<Reply<()>>>,
}

impl Ticket {
    /// Only another body on this payload needs its transport copy back.
    /// Status, seal and renewal requests do not borrow that storage.
    pub fn prior(&self) -> Option<Rc<Reply<()>>> {
        if self.request.borrow().strong_count() == 0 {
            return None;
        }
        self.returned.borrow().upgrade()
    }

    pub fn queue(
        &self,
        transport: Transport,
        bytes: u64,
        payload: Hold,
    ) -> Result<Hold, &'static str> {
        if self.request.borrow().strong_count() != 0 {
            return Err("Overlapping pipeline transfers.");
        }
        transport.update(|u| u.queued += bytes);
        let body = Rc::new(Body {
            transport,
            bytes,
            sending: Cell::new(false),
            payload,
        });
        self.request.replace(Rc::downgrade(&body));
        Ok(Hold::retain(body))
    }

    /// Replace individual estimates with one exact frame. It can be
    /// larger than the leader's reservation, but all members must belong
    /// to this budget and have pinned their own share of both copies.
    pub fn batch<'m>(
        &self,
        transport: Transport,
        scope: (Session, u64),
        bytes: u64,
        members: impl IntoIterator<Item = &'m mut BatchMember>,
    ) -> Result<Hold, &'static str> {
        // Validate every contribution first. An invalid offer leaves
        // all valid peers queued and available for a different frame.
        let members: Vec<_> = members.into_iter().collect();
        let Some(first) = members.first() else {
            return Err("Missing batch contributions.");
        };
        let mut expected = first.header;
        for member in &members {
            if !Rc::ptr_eq(&member.transport.0, &transport.0)
                || member.scope != scope
                || member.queued == 0
                || member.header != first.header
            {
                return Err("Invalid batch contribution.");
            }
            expected += member.queued;
        }
        if members.len() < 2 || expected != bytes {
            return Err("Batch frame size does not match its contributions.");
        }
        let buffers = Hold::group(
            members
                .iter()
                .map(|member| member.buffers.clone())
                .collect(),
        );
        let demand = self.queue(transport, bytes, buffers)?;
        for member in members {
            member.dequeue();
        }
        Ok(demand)
    }

    pub fn dispatch(&self, permit: Hold) -> Result<Hold, &'static str> {
        let Some(body) = self.request.borrow().upgrade() else {
            return Ok(permit);
        };
        if body.sending.replace(true) {
            return Err("Overlapping pipeline transfers.");
        }
        body.transport.update(|u| {
            u.queued -= body.bytes;
            u.in_flight += body.bytes;
        });
        let returned = Rc::new(Reply::default());
        self.returned.replace(Rc::downgrade(&returned));
        let flight = Flight {
            transport: body.transport.clone(),
            bytes: body.bytes,
            request: Rc::downgrade(&body),
            _payload: body.payload.clone(),
            returned,
        };
        Ok(Hold::retain((flight, permit)))
    }
}
