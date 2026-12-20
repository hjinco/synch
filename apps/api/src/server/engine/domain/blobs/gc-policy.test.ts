import { describe, expect, it } from "vitest";
import { decideBlobCollection } from "./gc-policy";

describe("blob GC policy", () => {
  it("retains live blobs even when they have no references", () => {
    expect(
      decideBlobCollection(
        {
          state: "live",
          deleteAfter: 1,
          hasCurrentReference: false,
          hasRetainedHistory: false,
        },
        2,
      ),
    ).toEqual({ kind: "retained", reason: "live" });
  });

  it("retains a staged blob until its grace period expires", () => {
    expect(
      decideBlobCollection(
        {
          state: "staged",
          deleteAfter: 3,
          hasCurrentReference: false,
          hasRetainedHistory: false,
        },
        2,
      ),
    ).toEqual({ kind: "retained", reason: "grace_period" });
  });

  it("retains expired blobs referenced by current state or history", () => {
    const base = {
      state: "pending_delete" as const,
      deleteAfter: 1,
      hasCurrentReference: false,
      hasRetainedHistory: false,
    };

    expect(decideBlobCollection({ ...base, hasCurrentReference: true }, 2)).toEqual({
      kind: "retained",
      reason: "current_reference",
    });
    expect(decideBlobCollection({ ...base, hasRetainedHistory: true }, 2)).toEqual({
      kind: "retained",
      reason: "retained_history",
    });
  });

  it("only the retry cutoff admits a previously claimed object, and both pins still apply", () => {
    const facts = {
      state: "deleting" as const,
      deleteAfter: 10,
      hasCurrentReference: false,
      hasRetainedHistory: false,
    };
    expect(decideBlobCollection(facts, 11).kind).toBe("retained");
    expect(decideBlobCollection(facts, 11, 9).kind).toBe("retained");
    expect(decideBlobCollection(facts, 5, 10).kind).toBe("collectible");
    expect(decideBlobCollection({ ...facts, deleteAfter: null }, 11, 11).kind).toBe("retained");
    expect(decideBlobCollection({ ...facts, hasCurrentReference: true }, 11, 11).kind).toBe(
      "retained",
    );
    expect(decideBlobCollection({ ...facts, hasRetainedHistory: true }, 11, 11).kind).toBe(
      "retained",
    );
    for (const state of ["pending_delete", "staged"] as const) {
      expect(decideBlobCollection({ ...facts, state }, 5, 10).kind).toBe("retained");
    }
  });
});
