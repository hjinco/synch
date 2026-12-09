import { createDeferred } from "../clock/deferred";
import { afterEach } from "vitest";
import { SyncContentRuntime, type SyncContentRuntimeOptions } from "../../content/content-runtime";

const runtimes = new Set<SyncContentRuntime>();

afterEach(async () => {
  const owned = [...runtimes];
  runtimes.clear();
  await Promise.all(owned.map((runtime) => runtime.dispose()));
});

/** Standalone service tests own and release their content runtime. */
export function createTestContentRuntime(options: SyncContentRuntimeOptions = {}): SyncContentRuntime {
  const runtime = new SyncContentRuntime(options);
  runtimes.add(runtime);
  return runtime;
}

/** Hold the shared budget with a real file read until the test lets it finish. */
export async function holdFileRead(runtime: SyncContentRuntime, size = 1) {
  const started = createDeferred();
  const finish = createDeferred();
  const hash = runtime.hashFile("held.bin", size, async () => {
    started.resolve();
    await finish.promise;
    return new Uint8Array(size);
  });
  await Promise.race([started.promise, hash]);
  return async () => {
    finish.resolve();
    await hash;
  };
}
