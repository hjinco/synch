//! Replay and minimization shared by the explorer and fault benchmarks.

#[cfg(feature = "correctness")]
pub mod events;

/// Keep the observations made before a simulator assertion. All clients
/// and the remote are discarded on unwind. Retrying always builds a new run.
pub fn capture<T>(run: impl FnOnce() -> crate::Result<T>) -> crate::Result<T> {
    use std::panic::{AssertUnwindSafe, catch_unwind};
    catch_unwind(AssertUnwindSafe(run)).unwrap_or_else(|payload| {
        let message = payload
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| payload.downcast_ref::<&str>().copied())
            .unwrap_or("unknown panic");
        Err(format!("simulation panic: {message}").into())
    })
}

/// Require an exact history, including its end. Detect truncated and extra
/// events at the first missing step.
pub fn verify_steps<T: PartialEq>(label: &str, expected: &[T], actual: &[T]) -> Result<(), String> {
    if expected == actual {
        return Ok(());
    }
    let step = expected
        .iter()
        .zip(actual)
        .take_while(|(a, b)| a == b)
        .count();
    Err(format!("replay diverged at {label} {step}"))
}

/// Remove chunks while keeping prerequisites and the original failure.
/// Infrastructure errors must immediately stop the reduction.
pub fn reduce_chunks<S: Clone, T, E>(
    state: &mut S,
    events: impl Fn(&mut S) -> &mut Vec<T>,
    valid: impl Fn(&S) -> bool,
    mut fails: impl FnMut(&S) -> Result<bool, E>,
) -> Result<(), E> {
    let mut width = events(state).len();
    while width > 0 {
        let mut start = 0;
        while start + width <= events(state).len() {
            let mut candidate = state.clone();
            events(&mut candidate).drain(start..start + width);
            if valid(&candidate) && fails(&candidate)? {
                *state = candidate;
            } else {
                start += 1;
            }
        }
        width /= 2;
    }
    Ok(())
}
