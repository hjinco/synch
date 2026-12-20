import { expect, it } from "vitest";
import { assessRepair, finishRepair } from "./repair-policy";
import { decideManualPause } from "./pause-policy";

it("keeps persisted manual and unknown causes until an authorized action resolves them", () => {
  const manual = { pausedAt: 1, reason: "manual: stop" };
  const unknown = { pausedAt: 2, reason: "integrity check failed" };
  expect(decideManualPause(manual, null)).toEqual({ kind: "resume" });
  expect(decideManualPause(unknown, null)).toEqual({ kind: "repair_required" });
  for (const pause of [manual, unknown]) {
    expect(assessRepair(pause, 0)).toMatchObject({ status: "manual_repair_required", pause });
  }
});

it("keeps a repair pause after partial object deletion and clears it when repair completes", () => {
  const pause = { pausedAt: 4, reason: "staged blob abc remained staged for at least one hour" };
  expect(assessRepair(pause, 1)).toBeNull();
  expect(finishRepair(pause, 1, 0, 9, "blob_storage_delete_failed")).toMatchObject({
    status: "manual_repair_required",
    pause,
    issue: "blob_storage_delete_failed",
    deletedStagedBlobCount: 1,
  });
  expect(finishRepair(pause, 1, 0, 9)).toMatchObject({ status: "repaired", pause: null });
});
