import { expect, it } from "vitest";
import { canReadV2Blob, type V2BlobFacts } from "./access-policy";
import { decideBlobCollection } from "./gc-policy";

it.each([
	{ state: "staged", deleteAfter: 100, allowed: true },
	{ state: "live", deleteAfter: null, allowed: true },
	{ state: "live", deleteAfter: 100, allowed: true },
	{ state: "deleting", deleteAfter: 100, allowed: false },
	{ state: "unknown", deleteAfter: null, allowed: false },
])("checks v2 reads for $state with deadline $deleteAfter", ({ state, deleteAfter, allowed }) => {
	const blob = { state, deleteAfter } as V2BlobFacts;
	expect(canReadV2Blob(blob)).toBe(allowed);
});

it("denies reading a missing v2 blob row", () => {
	expect(canReadV2Blob(null)).toBe(false);
});

it.each([
	{ hasCurrentReference: false, hasRetainedHistory: false, allowed: false },
	{ hasCurrentReference: true, hasRetainedHistory: false, allowed: true },
	{ hasCurrentReference: false, hasRetainedHistory: true, allowed: true },
	{ hasCurrentReference: true, hasRetainedHistory: true, allowed: true },
])("keeps retirement grace independent of v2 access: %j", ({ allowed, ...references }) => {
	const blob = { state: "pending_delete", references } as const;
	expect(decideBlobCollection({ state: blob.state, ...references, deleteAfter: 11 }, 10).kind).toBe("retained");
	expect(canReadV2Blob(blob)).toBe(allowed);
});
