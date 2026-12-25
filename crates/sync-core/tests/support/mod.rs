use sync_core::*;

pub const fn file(path: u128, byte: u8) -> File {
    File {
        path: PathId(path),
        digest: Digest([byte; 32]),
    }
}

pub const A: File = file(1, 1);
pub const B: File = file(1, 2);
pub const C: File = file(1, 3);
pub const START: Head = Head {
    revision: 1,
    content: Some(A),
};

pub fn entry() -> Entry {
    Entry::synced(EntryId(1), START).unwrap()
}

pub fn send(entry: &mut Entry, event: Event) -> Option<Effect> {
    let (next, effect) = entry.step(event).unwrap().persisted();
    assert!(next.base().revision >= entry.base().revision);
    assert!(next.remote().revision >= entry.remote().revision);
    next.check().unwrap();
    *entry = next;
    effect
}

pub fn complete(entry: &mut Entry, outcome: Outcome) -> Option<Effect> {
    let token = entry.active().unwrap().token;
    send(entry, Event::Completed(token, outcome))
}
