//! Block transfers share the same queue for scheduled, history, targeted
//! and replica pulls. The adapter never selects a different live socket.
use super::Work;
use crate::application::blocks::{
    Session,
    session::{Drain, drain},
};
use crate::{operations::Attachment, scheduler::PushResult};

pub(super) async fn execute<H: Session + ?Sized>(
    host: &H,
    socket: &H::Socket,
    attachment: &Attachment<H::Store>,
    id: u64,
    work: Work,
) -> Result<PushResult, H::Error> {
    Box::pin(drain(host, socket, attachment, id, Drain::Transfer(work))).await
}

pub(super) async fn pull_replica<H: Session>(
    host: &H,
    attachment: &Attachment<H::Store>,
    version: crate::operations::FileVersion,
    socket: H::Socket,
) -> Result<(), H::Error> {
    use crate::application::activity;

    host.runtime()
        .activity(host.progress(), activity::Kind::Pull, async |activity| {
            drain(host, &socket, attachment, activity, Drain::Replica(version))
                .await
                .map(drop)
        })
        .await
}
