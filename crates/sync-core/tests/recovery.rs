use sync_core::publication::recovery::*;

#[test]
fn only_proven_unsubmitted_uploads_can_be_rolled_back() {
    for journal in [Journal::Sending, Journal::Unmarked, Journal::Committing] {
        for status in [
            Status::Open,
            Status::Missing,
            Status::Sealed,
            Status::Closed,
        ] {
            let plan = journal.resume(status);
            if journal == Journal::Committing && status == Status::Open {
                assert!(plan.is_none());
                continue;
            }
            let plan = plan.unwrap();
            assert_eq!(
                plan.rollback,
                journal == Journal::Sending || status == Status::Open
            );
            assert_eq!(
                plan.receipt_only(),
                matches!(status, Status::Missing | Status::Closed)
            );
            assert_eq!(
                journal.changed(plan.rollback),
                match journal {
                    Journal::Committing => Changed::CancelAndResolve,
                    Journal::Sending => Changed::RollBack,
                    Journal::Unmarked if status == Status::Open => Changed::RollBack,
                    Journal::Unmarked => Changed::KeepJournal,
                }
            );
        }
    }
    assert_eq!(Journal::Sending.changed(false), Changed::KeepJournal);
    assert_eq!(Journal::Committing.changed(true), Changed::CancelAndResolve);
}

#[test]
fn a_cache_miss_cannot_cancel_an_ambiguous_transfer() {
    for (status, hit, miss) in [
        (Status::Open, Block::RetryCiphertext, Block::Cancel),
        (
            Status::Missing,
            Block::RetryCiphertext,
            Block::LookupReceipt,
        ),
        (Status::Sealed, Block::Commit, Block::Commit),
        (Status::Closed, Block::LookupReceipt, Block::LookupReceipt),
    ] {
        let resume = Journal::Unmarked.resume(status).unwrap();
        assert_eq!(resume.block(true), hit);
        assert_eq!(resume.block(false), miss);
    }
}

#[test]
fn an_expired_receipt_never_authorizes_a_new_identity() {
    let resolve = |rejection: Rejection, context, live| {
        rejection
            .check(context)
            .map_or(Resolution::Propagate, |check| check.resolve(live))
    };
    for (context, invalid, stale) in [
        (
            Context::Publish,
            Resolution::Propagate,
            Resolution::Propagate,
        ),
        (Context::Lookup, Resolution::Replan, Resolution::Propagate),
        (
            Context::Cancelled,
            Resolution::Reopen,
            Resolution::Propagate,
        ),
        (
            Context::Refresh(Journal::Unmarked),
            Resolution::Propagate,
            Resolution::Rejected,
        ),
        (
            Context::Refresh(Journal::Sending),
            Resolution::Propagate,
            Resolution::Rejected,
        ),
        (
            Context::Refresh(Journal::Committing),
            Resolution::Rejected,
            Resolution::Rejected,
        ),
    ] {
        assert_eq!(
            resolve(Rejection::Other, context, true),
            Resolution::Propagate
        );
        assert_eq!(resolve(Rejection::InvalidTransfer, context, true), invalid);
        assert_eq!(resolve(Rejection::Stale, context, true), stale);
        assert_eq!(
            resolve(Rejection::InvalidTransfer, context, false),
            Resolution::Propagate
        );
        assert_eq!(
            resolve(Rejection::Stale, context, false),
            if matches!(context, Context::Refresh(_)) {
                Resolution::Defer
            } else {
                Resolution::Propagate
            }
        );
    }
}
