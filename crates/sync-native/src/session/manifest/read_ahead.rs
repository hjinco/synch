//! Limit the slice offered to the sequential source. The planner still owns
//! exactly one pre-priced window and the shared stream verifies length and EOF.
use super::*;
use std::time::{Duration, Instant};
use sync_resources::memory::PlanningMetrics;

pub(super) use sync_resources::memory::PlanningReads;

struct Window {
    width: usize,
    cap: usize,
    fast: u8,
}

impl Window {
    fn new(cap: usize) -> Self {
        Self {
            width: cap.min(128 << 10),
            cap,
            fast: 0,
        }
    }

    fn observe(&mut self, n: usize, elapsed: Duration) {
        if elapsed >= Duration::from_millis(8) {
            self.width = (self.width / 2).max(16 << 10).min(self.cap);
            self.fast = 0;
        } else if n == self.width && elapsed <= Duration::from_millis(2) {
            self.fast += 1;
            if self.fast == 4 {
                self.width = (self.width * 2).min(self.cap);
                self.fast = 0;
            }
        } else {
            self.fast = 0;
        }
    }
}

// Travels with the provisional plan until the executor actually receives it.
// A failed identity check or cancellation discards the complete pass.
pub(super) struct Pass {
    reads: PlanningReads,
    stats: PlanningMetrics,
    pub accepted: bool,
}

impl Drop for Pass {
    fn drop(&mut self) {
        self.reads.finish(self.stats, self.accepted);
    }
}

pub(super) struct Reader<'a, S> {
    source: &'a mut S,
    window: Option<Window>,
    pub pass: Pass,
}

impl<'a, S: SequentialSource> Reader<'a, S> {
    pub fn new(source: &'a mut S, reads: PlanningReads) -> Self {
        Self {
            window: reads
                .adaptive
                .then(|| Window::new(plan::read_window(source.length()))),
            source,
            pass: Pass {
                reads,
                stats: PlanningMetrics::default(),
                accepted: false,
            },
        }
    }
}

impl<S: SequentialSource<Error = Error>> SequentialSource for Reader<'_, S> {
    type Error = Error;
    fn length(&self) -> u64 {
        self.source.length()
    }
    fn check_identity(&self) -> Result<()> {
        self.source.check_identity()
    }
    fn changed() -> Error {
        S::changed()
    }
    fn invalid(message: &str) -> Error {
        S::invalid(message)
    }

    fn read_next(&mut self, buffer: &mut [u8]) -> Result<usize> {
        let stats = &mut self.pass.stats;
        let width = self
            .window
            .as_ref()
            .map_or(buffer.len(), |w| w.width.min(buffer.len()));
        let started = self.window.as_ref().map(|_| Instant::now());
        let n = self.source.read_next(&mut buffer[..width])?;
        if n > width {
            return Err(S::invalid("Read exceeded the supplied window"));
        }
        stats.calls += 1;
        stats.bytes += n as u64;
        stats.peak_read_bytes = stats.peak_read_bytes.max(n as u64);
        if let (Some(window), Some(start)) = (&mut self.window, started) {
            let previous = window.width;
            window.observe(n, start.elapsed());
            stats.window_changes += u64::from(window.width != previous);
        }
        Ok(n)
    }
}

#[test]
fn fast_full_reads_grow_slow_reads_shrink_and_short_reads_do_not_grow() {
    let mut window = Window::new(1_048_577);
    for _ in 0..20 {
        window.observe(1, Duration::ZERO);
    }
    assert_eq!(window.width, 128 << 10);
    for _ in 0..20 {
        window.observe(window.width, Duration::ZERO);
    }
    assert_eq!(window.width, window.cap);
    for _ in 0..20 {
        window.observe(window.width, Duration::from_millis(10));
    }
    assert_eq!(window.width, 16 << 10);
    let mut tiny = Window::new(1);
    tiny.observe(1, Duration::from_millis(10));
    assert_eq!(tiny.width, 1);
}
