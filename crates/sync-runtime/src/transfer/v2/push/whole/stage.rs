//! V2 file admission, whole-file verification and the optional single PUT.
use super::{
    Publication, Request, prepare,
    uploads::{PendingPut, ReadyContent},
};
use crate::{
    execution::admission::Admission,
    transfer::v2::push::{
        blocked::Reason,
        service::{FileIo, Outcome, Upload, Work},
    },
};

pub(in crate::transfer::v2::push) type Open =
    crate::transfer::v2::push::workspace::Open<prepare::Input>;

pub(in crate::transfer::v2::push) enum Staged {
    Cancelled,
    Deferred,
    Pending(PendingPut),
    Ready(ReadyContent),
    Retry,
    Quota,
}

#[allow(async_fn_in_trait)]
pub(in crate::transfer::v2::push) trait WholeFile: FileIo {
    async fn open(&self, file: &Self::File) -> Result<Open, Self::Error>;
    async fn block(&self, file: &Self::File, block: Reason) -> Result<(), Self::Error>;
    async fn prepare(
        &self,
        file: &Self::File,
        plan: prepare::UploadPlan<'_>,
        admission: &Admission,
    ) -> Result<Staged, Self::Error>;
    async fn upload(&self, file: &Self::File, put: PendingPut) -> Result<Staged, Self::Error>;
}

pub(in crate::transfer::v2::push) struct Pending {
    request: Box<Request>,
    put: PendingPut,
}

impl<I: WholeFile> Upload for I {
    type Pending = Pending;
    type Publication = Publication;

    async fn stage(
        &self,
        id: &str,
        file: &Self::File,
        admission: &Admission,
    ) -> Result<Work<Self>, Self::Error> {
        let input = match self.open(file).await? {
            Open::Deferred => return Ok(Work::Complete(Outcome::Deferred)),
            Open::Retry => return Ok(Work::Complete(Outcome::Retry)),
            Open::Inspect(input) => input,
        };
        if admission.stopped() {
            return Ok(Work::Cancelled);
        }
        if input.request.entry_id != id {
            return Err(I::invalid("Push entry changed during preparation"));
        }
        let outcome = match prepare::inspect(&input).map_err(|e| I::invalid(&e))? {
            prepare::Action::Delete => {
                Outcome::Ready(Publication::new(input.request, None).map_err(I::invalid)?)
            }
            prepare::Action::Block(block) => {
                self.block(file, block).await?;
                Outcome::Blocked(block)
            }
            prepare::Action::Upload(plan) => {
                let staged = self.prepare(file, plan, admission).await?;
                return staged_work::<Self>(input.request, staged);
            }
        };
        Ok(Work::Complete(outcome))
    }

    async fn transfer(
        &self,
        file: &Self::File,
        pending: Pending,
    ) -> Result<Work<Self>, Self::Error> {
        let staged = self.upload(file, pending.put).await?;
        staged_work::<Self>(pending.request, staged)
    }
}

fn staged_work<I: WholeFile>(request: Box<Request>, staged: Staged) -> Result<Work<I>, I::Error> {
    Ok(Work::Complete(match staged {
        Staged::Cancelled => return Ok(Work::Cancelled),
        Staged::Pending(put) => return Ok(Work::Prepared(Pending { request, put })),
        Staged::Ready(content) => {
            Outcome::Ready(Publication::new(request, Some(content)).map_err(I::invalid)?)
        }
        Staged::Deferred => Outcome::Deferred,
        Staged::Retry => Outcome::Retry,
        Staged::Quota => Outcome::Quota,
    }))
}
