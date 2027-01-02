use super::{EntryId, Planner, file};
use sync_core::{
    Local, Mutation, Token,
    planner::{push::*, state::Image},
    publication::{Phase, Proof, Work},
    scan::Source,
};

const ID: Mutation = Mutation(42);
const DELIVERY: Token = Token {
    entry: EntryId(5),
    sequence: 3,
};

#[test]
fn the_scan_skips_only_confirmed_unchanged_owners() {
    assert_eq!(
        Planner::read_source(Source::Owned, || true, || unreachable!()),
        Read::Cached
    );
    for source in [
        Source::Owned,
        Source::Unowned,
        Source::Deleting,
        Source::Moving,
    ] {
        assert_eq!(Planner::read_source(source, || false, || true), Read::Hash);
        assert_eq!(
            Planner::read_source(source, || false, || false),
            Read::Defer {
                possible_move: matches!(source, Source::Unowned | Source::Moving)
            }
        );
    }
    assert_eq!(
        Planner::read_source(Source::Moving, || unreachable!(), || true),
        Read::Hash
    );
}

#[test]
fn a_draft_needs_an_observation_but_a_possible_receipt_survives_invalidation() {
    let unverified = Image::Unverified {
        path: None,
        digest: None,
    };
    let push = |image, request| Planner::push(DELIVERY, image, request);
    let new = push(Image::File(file(1, 2)), Work::Seal);
    assert_eq!(new.draft.generation, DELIVERY.sequence);
    assert_eq!(new.draft.local, Local::Verified(Some(file(1, 2))));
    assert_eq!(new.plan(), Ok(Command::Body));
    assert!(push(Image::Deleted, Work::Seal).plan().is_err());
    assert_eq!(
        push(Image::Deleted, Work::VerifyMetadata).plan(),
        Ok(Command::Metadata(Metadata::Verify))
    );
    for request in [Work::Seal, Work::VerifyMetadata] {
        assert_eq!(push(unverified, request).plan(), Ok(Command::AwaitHash));
    }
    let retry = Phase::Submitted.plan(ID, Proof::SubmittedUpload);
    assert_eq!(retry, Work::ReplayUpload(ID));
    for image in [unverified, Image::Deleted, Image::File(file(2, 3))] {
        assert_eq!(push(image, retry).plan(), Ok(Command::ReplayUpload(ID)));
        assert_eq!(
            push(image, Work::ReplayMetadata(ID)).plan(),
            Ok(Command::Metadata(Metadata::Replay(ID)))
        );
    }
    assert_eq!(
        Metadata::<Mutation>::Verify.verified(|| unreachable!()),
        AfterMetadata::Dispatch
    );
    assert_eq!(
        Metadata::Replay(ID).verified(|| false),
        AfterMetadata::Defer
    );
    assert_eq!(
        Metadata::Replay(ID).verified(|| true),
        AfterMetadata::Replay(ID)
    );
}

#[test]
fn only_new_single_block_edits_can_skip_partitioning() {
    for base in [
        Base::New,
        Base::Block {
            same_name: true,
            same_digest: false,
        },
    ] {
        assert_eq!(Planner::seal(base, true, 10, 10), Seal::Direct);
        assert_eq!(Planner::seal(base, true, 11, 10), Seal::Partition);
        assert_eq!(Planner::seal(base, false, 10, 10), Seal::Partition);
    }
    for base in [
        Base::Other,
        Base::Block {
            same_name: false,
            same_digest: false,
        },
        Base::Block {
            same_name: true,
            same_digest: true,
        },
    ] {
        assert_eq!(Planner::seal(base, true, 1, 10), Seal::Partition);
    }
}
