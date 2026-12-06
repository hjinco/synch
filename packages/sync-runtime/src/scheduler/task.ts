// Publish the promise before starting work that can synchronously call back
// into the scheduler. Reentrant callers must join the same operation.
export function pendingTask() {
  let start!: (work: Promise<void>) => void;
  const promise = new Promise<void>(resolve => { start = resolve; });
  return { promise, start };
}
