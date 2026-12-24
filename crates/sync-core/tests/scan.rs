use sync_core::scan::{transfer::*, *};

fn unowned() -> Observed {
    Observed {
        deferred: false,
        unchanged: false,
        different_spelling: false,
        reserved: None,
        owned: false,
    }
}

#[test]
fn an_exact_owner_or_a_dispatch_cannot_consume_a_missing_copy() {
    let mut matches = Matches::new([1], false);
    for index in [3, 1, 0, 2, 4] {
        matches.missing(index, Some("equal"), index == 3, index == 2);
    }
    let observe = |file| matches.observe("equal", file);
    assert_eq!(
        observe(Observed {
            unchanged: true,
            owned: true,
            ..unowned()
        }),
        Change::Refresh
    );
    assert_eq!(
        observe(Observed {
            different_spelling: true,
            owned: true,
            ..unowned()
        }),
        Change::Ignore
    );
    assert_eq!(
        observe(Observed {
            deferred: true,
            unchanged: true,
            ..unowned()
        }),
        Change::Ignore
    );
    assert_eq!(
        observe(Observed {
            reserved: Some(1),
            ..unowned()
        }),
        Change::Upsert(Some(1))
    );
    assert_eq!(
        observe(Observed {
            owned: true,
            ..unowned()
        }),
        Change::Upsert(None)
    );
    assert_eq!(observe(unowned()), Change::CheckDispatch { missing: true });
    assert_eq!(matches.claim("equal"), Some(0));
    assert_eq!(matches.claim("equal"), Some(4));
    assert_eq!(matches.claim("equal"), None);
    for index in [0, 1, 4] {
        assert_eq!(matches.absent(index, false, true, false), Absence::Keep);
    }
}

#[test]
fn an_unreadable_destination_cannot_turn_an_unconfirmed_move_into_a_delete() {
    assert!(Source::Moving.could_hide_move());
    assert!(Source::Unowned.could_hide_move());
    assert!(!Source::Owned.could_hide_move());
    assert!(!Source::Deleting.can_reuse_hash());
    assert!(Source::Owned.can_reuse_hash());
    let matches = Matches::new([], true);
    assert_eq!(matches.absent(0, false, true, false), Absence::Keep);
    assert_eq!(matches.absent(0, true, true, false), Absence::Delete);
    let matches = Matches::new([], false);
    assert_eq!(matches.absent(1, false, false, true), Absence::CancelCreate);
    assert_eq!(
        matches.absent(2, false, false, false),
        Absence::ClearPending
    );
}

#[test]
fn occupied_moves_wait_for_both_owners_before_using_the_watcher() {
    let owner = || Occupant {
        index: 4,
        expected: true,
        installed_here: true,
        conflicting_owner: false,
    };
    assert_eq!(
        destination(true, false, true, Some(owner())),
        Destination::Wait(4)
    );
    assert_eq!(
        destination(false, true, true, Some(owner())),
        Destination::Displace(4)
    );
    for prior in [
        None,
        Some(Occupant {
            expected: false,
            ..owner()
        }),
        Some(Occupant {
            installed_here: false,
            ..owner()
        }),
        Some(Occupant {
            conflicting_owner: true,
            ..owner()
        }),
    ] {
        assert_eq!(destination(false, true, true, prior), Destination::Ignore);
    }
    assert_eq!(destination(false, true, false, None), Destination::Vacant);
    assert!(!reserve_move(false, false, true));
    assert!(!reserve_move(false, true, false));
    assert!(reserve_move(false, true, true));
    assert!(reserve_move(true, false, false));
}

#[test]
fn compact_legacy_edits_need_proof_of_non_dispatch_even_if_the_file_disappears() {
    let mut e = Entry {
        pending: Pending::Legacy,
        local: Side::Missing,
        remote: Side::Live,
        has_blocks: false,
        block_base: false,
    };
    assert!(e.needs_state(true, false));
    assert!(!e.needs_state(true, true));
    assert!(!e.needs_state(false, false));
    assert_eq!(
        e.protection(true, false, false, false),
        Protection::HideLegacy
    );
    assert_eq!(
        e.protection(true, true, true, false),
        Protection::HideLegacy
    );
    assert_eq!(e.protection(true, false, true, false), Protection::Scan);
    e.has_blocks = true;
    e.pending = Pending::Block;
    assert!(e.needs_state(false, false));
    assert_eq!(e.protection(true, false, false, true), Protection::Inspect);
}

#[test]
fn only_an_installed_tombstone_releases_the_spelling() {
    let mut e = Entry {
        pending: Pending::None,
        local: Side::Missing,
        remote: Side::Deleted,
        has_blocks: true,
        block_base: false,
    };
    assert_eq!(e.protection(true, false, false, false), Protection::Inspect);
    e.block_base = true;
    assert_eq!(
        e.protection(true, false, false, false),
        Protection::ReleaseTombstone
    );
    e.local = Side::Live;
    e.remote = Side::Missing;
    assert_eq!(
        e.protection(false, false, false, false),
        Protection::InvalidLocal
    );
    e.remote = Side::Live;
    assert_eq!(
        e.protection(false, false, false, false),
        Protection::Inspect
    );
    assert_eq!(e.protection(false, false, false, true), Protection::Scan);
}

#[test]
fn a_journal_wins_over_a_local_reappearance_or_settings_reset() {
    for setting in [
        Setting::Ordinary,
        Setting::ExcludedDelete,
        Setting::CancelledDelete,
    ] {
        assert_eq!(inspect(false, setting, true, true), Action::Hold);
    }
    assert_eq!(
        inspect(true, Setting::ExcludedDelete, true, true),
        Action::CancelConfigDelete
    );
    assert_eq!(
        inspect(true, Setting::CancelledDelete, true, false),
        Action::RestoreConfig
    );
    assert_eq!(
        inspect(true, Setting::Ordinary, true, true),
        Action::Reappeared
    );
    assert_eq!(
        inspect(true, Setting::Ordinary, true, false),
        Action::KeepDelete
    );
    assert_eq!(
        inspect(true, Setting::Ordinary, false, true),
        Action::ScanDraft
    );
    assert!(track_move(true, true, true, false, || panic!()));
    assert!(track_move(false, false, true, true, || panic!()));
    assert!(!track_move(false, false, true, false, || false));
    assert!(!track_move(false, false, false, false, || panic!()));
}
