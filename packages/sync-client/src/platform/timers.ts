// Keep sync timers on the main window even when a popout closes.
// Resolve the functions at call time so the CLI can also use its own clock.
export function hostTimers() {
  return typeof window === "undefined"
    ? { setTimeout, clearTimeout, setInterval, clearInterval }
    : window;
}
