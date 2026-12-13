use super::*;
use std::rc::Weak;
pub(super) type Slot = payload::Payload<encrypted::Host<encrypted::Downloads>>;
type Loaded = payload::Loaded<encrypted::Host<encrypted::Downloads>>;
enum Prepared {
    Plain(String, Vec<u8>),
    // The pull slot owns the buffers and releases them with its reservation.
    Encrypted(Weak<Slot>),
}
impl Prepared {
    fn slot(&self) -> Rc<Slot> {
        let Self::Encrypted(blob) = self else {
            panic!("expected encrypted download")
        };
        blob.upgrade().expect("active pull slot")
    }
    fn read<T>(&self, id: &str, f: impl FnOnce(&str, &[u8]) -> T) -> T {
        match self {
            Self::Plain(path, bytes) => f(path, bytes),
            Self::Encrypted(_) => {
                let blob = self.slot().blob(id).unwrap();
                f(&blob.path, blob.content.bytes())
            }
        }
    }
}

/// Encrypted downloads hold a weak reference so staging cannot extend a reservation.
#[derive(Default)]
pub(in crate::test_support::sync) struct Staging {
    prepared: RefCell<HashMap<String, Prepared>>,
    copies: RefCell<HashMap<String, Vec<u8>>>,
}

impl Staging {
    pub fn prepare(&self, r: &Download<'_>, bytes: Vec<u8>) {
        self.prepared.borrow_mut().insert(
            r.state.entry_id.clone(),
            Prepared::Plain(r.final_path.into(), bytes),
        );
    }
    pub fn encrypted(&self, id: &str, blob: &Rc<Slot>) {
        self.prepared
            .borrow_mut()
            .insert(id.into(), Prepared::Encrypted(Rc::downgrade(blob)));
    }
    pub fn slot(&self, id: &str) -> Rc<Slot> {
        self.prepared.borrow()[id].slot()
    }
    pub fn loaded(&self, id: &str) -> Rc<Loaded> {
        self.slot(id).blob(id).unwrap()
    }
    pub fn read<T>(&self, id: &str, read: impl FnOnce(&str, &[u8]) -> T) -> T {
        self.prepared.borrow()[id].read(id, read)
    }
    pub fn stage_copy(&self, to: &str, bytes: Vec<u8>) -> String {
        let hash = hash(&bytes);
        self.copies.borrow_mut().insert(to.into(), bytes);
        hash
    }
    pub fn take_copy(&self, path: &str) -> Vec<u8> {
        self.copies
            .borrow_mut()
            .remove(path)
            .expect("missing staged conflict copy")
    }
}
