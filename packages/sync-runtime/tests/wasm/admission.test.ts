import { createBytesInFlightBudget } from "@synch/sync-runtime/content";
import { expect, it, vi } from "vitest";
import expected from "../fixtures/admission.json";
import { createTestContentRuntime, holdFileRead } from "../support/fixtures/content-runtime";
import { testSessionRuntime } from "../support/platform";

it("matches native admission counts across shared readers and isolates other sessions", async () => {
  const budget = createBytesInFlightBudget();
  const content = createTestContentRuntime({ byteBudget: budget });
  const other = createTestContentRuntime({ byteBudget: budget });
  const runtime = testSessionRuntime({ contentRuntime: content });
  const peer = testSessionRuntime({ contentRuntime: other });
  const independent = testSessionRuntime();
  const releases: (() => Promise<void>)[] = [];
  try {
    await content.hashFile(100, async () => new Uint8Array(100));
    expect(runtime.admissionMetrics()).toBeUndefined();
    runtime.enableAdmissionMetrics();
    independent.enableAdmissionMetrics();
    const empty = independent.admissionMetrics();
    releases.push(await holdFileRead(content, 7));
    peer.enableAdmissionMetrics();
    releases.push(await holdFileRead(other, 3));
    const read = vi.fn(async () => new Uint8Array(1));
    const waiting = Promise.allSettled([
      content.hashFile(Number.MAX_SAFE_INTEGER, read),
      other.hashFile(1, read),
    ]);
    await vi.waitFor(() => expect(peer.admissionMetrics()?.admissionWaits).toBe(2));
    const reason = new Error("private path.md");
    budget.dispose(reason);
    expect(await waiting).toEqual(Array(2).fill({ status: "rejected", reason }));
    expect(read).not.toHaveBeenCalled();
    expect(runtime.admissionMetrics()).toStrictEqual(expected);
    expect(peer.admissionMetrics()).toStrictEqual(expected);
    expect(empty?.admissionGrants).toBe(0);
    expect(independent.admissionMetrics()).toEqual(empty);
  } finally {
    budget.dispose();
    await Promise.all(releases.map(release => release()));
    await Promise.all([runtime.dispose(), peer.dispose(), independent.dispose()]);
  }
});
