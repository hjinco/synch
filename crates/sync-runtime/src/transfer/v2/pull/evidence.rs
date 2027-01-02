use super::{Destination, PullAction, Route};
use sync_trace::{
    Scope,
    evidence::{Detail, Subject, legacy::Legacy},
};

fn route(input: Route, decision: Destination) -> Legacy {
    let Route {
        deferred,
        rollback,
        deleted,
        external,
        moved,
        managed,
    } = input;
    Legacy::Route {
        deferred,
        rollback,
        deleted,
        external,
        moved,
        managed,
        result: decision,
    }
}

pub(super) fn record(scope: &Scope, id: &str, input: Route, decision: Destination) {
    scope.note(Subject::file(id), || Detail::Legacy(route(input, decision)));
}

pub(super) fn placement(
    scope: &Scope,
    id: &str,
    path: &str,
    action: &PullAction,
    reserved: bool,
    decision: Destination,
) {
    scope.note(Subject::file(id).at(path), || {
        Detail::Legacy(Legacy::Placement {
            planned: action.decision,
            fallback: action.if_reserved,
            reserved,
            result: decision,
        })
    });
}

pub(crate) fn replay(mut event: Legacy) -> Option<Legacy> {
    match event {
        Legacy::Route {
            deferred,
            rollback,
            deleted,
            external,
            moved,
            managed,
            ref mut result,
        } => {
            let input = Route {
                deferred,
                rollback,
                deleted,
                external,
                moved,
                managed,
            };
            *result = input.decision();
        }
        Legacy::Placement {
            planned,
            reserved,
            fallback,
            ref mut result,
        } => {
            let action = PullAction {
                decision: planned,
                if_reserved: fallback,
            };
            *result = action.destination(reserved);
        }
        _ => return None,
    }
    Some(event)
}
