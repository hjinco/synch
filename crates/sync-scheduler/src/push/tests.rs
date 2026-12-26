use super::*;

#[test]
fn only_a_full_homogeneous_tail_can_refill_on_regular_slots() {
    let page = Page::new(true, true);
    let limit = listing_window(Some(u64::MAX));
    assert_eq!(limit, 500);
    assert_eq!(listing_window(None), PAGE);
    assert!(page.extend(PAGE, limit));
    assert!(!page.extend(PAGE - 1, limit));
    assert!(!page.extend(limit, limit));
    assert!(!Page::new(true, false).extend(PAGE, limit));
    let count = |mut refill: Refills| {
        let mut count = 0;
        assert!(!refill.request(&page, Slot::SaveOnly, false, 0));
        assert!(!refill.request(&page, Slot::Regular, true, 0));
        assert!(!refill.request(&page, Slot::Regular, false, PAGE));
        while refill.request(&page, Slot::Regular, false, PAGE - 1) {
            count += 1;
        }
        count
    };
    for (kind, wide, expected) in [
        (Kind::Direct, true, 115),
        (Kind::Direct, false, 35),
        (Kind::Metadata, true, 5),
        (Kind::Metadata, false, 0),
        (Kind::Mixed, true, 0),
    ] {
        let jobs = std::iter::repeat_n(kind, limit);
        assert_eq!(
            count(page.refills(jobs.clone(), limit, true, wide)),
            expected
        );
        assert_eq!(count(page.refills(jobs.clone(), limit, false, wide)), 0);
        assert_eq!(count(page.refills(jobs.clone(), limit + 1, true, wide)), 0);
        assert_eq!(
            count(Page::new(false, true).refills(jobs, limit, true, wide)),
            0
        );
    }
    let mut jobs = vec![Kind::Direct; limit];
    jobs[limit - 1] = Kind::Metadata;
    assert_eq!(count(page.refills(jobs.into_iter(), limit, true, true)), 0);
}

#[test]
fn stop_precedes_saves_and_promotion_budget_is_shared_across_windows() {
    let mut page = Page::new(true, true);
    assert_eq!(page.admission(true, true, true), Admission::Quota);
    assert_eq!(page.admission(false, true, true), Admission::Yield);
    assert_eq!(page.admission(false, false, true), Admission::Promote);
    page.promoted(PAGE);
    assert_eq!(page.admission(false, false, true), Admission::Continue);
    let mut refill = page.refills([Kind::Direct; PAGE].into_iter(), PAGE, true, true);
    assert!(!refill.request(&page, Slot::Regular, false, 0));
    assert!(!recheck(0, true, true));
    assert!(!recheck(1, false, false));
    assert!(recheck(1, false, true));
    assert!(recheck(1, true, false));
    assert!(recheck(PAGE, false, false));
}
