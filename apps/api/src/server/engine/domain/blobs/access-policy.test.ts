import { expect, it } from "vitest";
import { canReadV2Blob, v2PublicationStatus, type V2BlobFacts } from "./access-policy";
import { decideBlobCollection } from "./gc-policy";

it.each([
	{ state: "staged", allowed: true },
	{ state: "live", allowed: true },
	{ state: "deleting", allowed: false },
	{ state: "unknown", allowed: false },
])("checks v2 reads and publication for $state", ({ state, allowed }) => {
	const blob = { state } as V2BlobFacts;
	expect(canReadV2Blob(blob)).toBe(allowed);
	expect(v2PublicationStatus({ exists: true, blob })).toBe(allowed ? "available" : "missing_object");
});

it("distinguishes missing reservations from missing objects at commit", () => {
	expect(canReadV2Blob(null)).toBe(false);
	expect(v2PublicationStatus({ exists: true, blob: null })).toBe("missing_row");
	expect(v2PublicationStatus({ exists: false })).toBe("missing_object");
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
	expect(v2PublicationStatus({ exists: true, blob })).toBe(allowed ? "available" : "missing_object");
});
