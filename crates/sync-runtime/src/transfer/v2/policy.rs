//! Adapt the session file policy to whole-file upload admission.
use super::push;
use crate::{
    execution::admission::Admission,
    session::{FileHost, FileOperation},
};
use std::rc::Rc;
impl<H: FileHost> push::workspace::FilePolicy<H::Error> for FileOperation<H> {
    fn excludes_device(&self, path: &str) -> Result<bool, H::Error> {
        self.excludes_upload(path)
    }
    async fn excludes_alias(&self, path: &str) -> Result<bool, H::Error> {
        Ok(self.alias(path).await?.excluded())
    }
    fn check_push(&self) -> Result<(), H::Error> {
        self.check("push")
    }
}

impl<H: FileHost> push::adapter::Policy<H::Error> for FileOperation<H> {
    fn watch_push(&self, generation: u64, admission: &Rc<Admission>) {
        self.host
            .session_state()
            .scheduler
            .schedule
            .borrow_mut()
            .watch_push(generation, admission);
    }
    fn should_yield(&self, generation: u64) -> bool {
        self.should_yield(generation)
    }
    fn check_attachment(&self) -> Result<(), H::Error> {
        self.check_attachment()
    }
    fn admit_upload(&self, path: &str) -> Result<(), H::Error> {
        self.upload(path)
    }
}
