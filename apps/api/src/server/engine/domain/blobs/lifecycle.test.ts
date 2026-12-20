import { describe, expect, it } from "vitest";
import { blobPinReason, decideBlobReferenceChange, isBlobPinned } from "./lifecycle";

describe("blob lifecycle", () => {
  it("makes a committed reference live and clears any retirement deadline", () => {
    expect(decideBlobReferenceChange({ kind: "attach" }, 5)).toEqual({
      kind: "update",
      state: "live",
      deleteAfter: null,
    });
  });

  it.each([false, true])(
    "preserves another current reference with history=%s",
    (hasRetainedHistory) => {
      const references = { hasCurrentReference: true, hasRetainedHistory };
      expect(decideBlobReferenceChange({ kind: "release", references }, 5)).toEqual({
        kind: "retain",
        reason: "current_reference",
      });
    },
  );

  it.each([false, true])(
    "starts retirement on last release with history=%s",
    (hasRetainedHistory) => {
      const references = { hasCurrentReference: false, hasRetainedHistory };
      expect(decideBlobReferenceChange({ kind: "release", references }, 5)).toEqual({
        kind: "update",
        state: "pending_delete",
        deleteAfter: 5,
      });
    },
  );

  it("retains an object on explicit deletion while history still references it", () => {
    const facts = {
      state: "pending_delete" as const,
      deleteAfter: 5,
      hasCurrentReference: false,
      hasRetainedHistory: true,
    };
    expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 9)).toEqual({
      kind: "retain",
      reason: "retained_history",
    });
  });

  it.each([
    { state: "live", deleteAfter: null, expected: 5 },
    { state: "live", deleteAfter: 10, expected: 5 },
    { state: "pending_delete", deleteAfter: 3, expected: 3 },
    { state: "pending_delete", deleteAfter: 10, expected: 5 },
  ] as const)(
    "schedules explicit deletion without postponing existing work: %j",
    ({ state, deleteAfter, expected }) => {
      const facts = { state, deleteAfter, hasCurrentReference: false, hasRetainedHistory: false };
      expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 5)).toEqual({
        kind: "update",
        state: "pending_delete",
        deleteAfter: expected,
      });
    },
  );

  it.each([
    { state: "staged", hasCurrentReference: false, reason: "staged" },
    { state: "deleting", hasCurrentReference: false, reason: "deleting" },
    { state: "live", hasCurrentReference: true, reason: "current_reference" },
  ] as const)(
    "leaves protected objects alone on explicit deletion: %j",
    ({ state, hasCurrentReference, reason }) => {
      const facts = { state, deleteAfter: 10, hasCurrentReference, hasRetainedHistory: false };
      expect(decideBlobReferenceChange({ kind: "request_deletion", facts }, 5)).toEqual({
        kind: "retain",
        reason,
      });
    },
  );

  it.each([
    { hasCurrentReference: false, hasRetainedHistory: false, reason: null },
    { hasCurrentReference: true, hasRetainedHistory: false, reason: "current_reference" },
    { hasCurrentReference: false, hasRetainedHistory: true, reason: "retained_history" },
    { hasCurrentReference: true, hasRetainedHistory: true, reason: "current_reference" },
  ])("pins ciphertext according to references: %j", ({ reason, ...facts }) => {
    expect(blobPinReason(facts)).toBe(reason);
    expect(isBlobPinned(facts)).toBe(reason !== null);
  });
});
