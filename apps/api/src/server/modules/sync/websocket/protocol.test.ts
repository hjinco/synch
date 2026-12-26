import { envelope } from "../../../../../test/helpers/metadata-envelope";
import { testId } from "../../../../../test/helpers/uuid";
import { describe, expect, it } from "bun:test";

import {
	formatClientControlMessageError,
	parseClientControlMessage,
} from "./protocol";
import type { ClientControlMessage } from "./requests";

describe("sync protocol schema", () => {
	it("keeps upload sessions and manifest reads on HTTP", () => {
		const transferId = testId("transfer");
		const rootId = testId("root");
		const entryId = testId("entry");
		const read = { rootId, readId: testId("read") };
		for (const request of [
			{ type: "begin_upload", plan: {
				transferId, entryId, mutationId: testId("mutation"), baseRevision: 0, reuseRoot: false,
				root: { blobId: rootId, kind: "manifest", sizeBytes: 64 }, memberKind: "block", expectedMembers: 1,
			} },
			{ type: "declare_members", transferId, parentId: rootId, batch: 0, children: [
				{ blobId: testId("child"), kind: "block", sizeBytes: 64, intent: "new" },
			] },
			...["upload_status", "renew_upload", "seal_upload", "cancel_upload"].map(type => ({ type, transferId })),
			{ type: "acquire_read", ...read, entryId, revision: 1 },
			{ type: "release_read", ...read },
			{ type: "list_members", ...read },
		]) {
			expect(parseClientControlMessage({ requestId: "test", ...request }).success, request.type).toBe(false);
		}
	});

	it.each([
		{ reason: "empty list", entryIds: [] },
		{ reason: "empty ID", entryIds: [""] },
		{ reason: "malformed ID", entryIds: ["bad-id"] },
		{ reason: "uppercase UUID", entryIds: [testId("entry").toUpperCase()] },
		{ reason: "over 100 IDs", entryIds: Array.from({ length: 101 }, (_, index) => testId(`entry-${index}`)) },
	])("rejects invalid recovery entry IDs ($reason)", ({ entryIds }) => {
		expect(parseClientControlMessage({
			type: "list_entry_states", requestId: "recovery", sinceCursor: 0,
			targetCursor: null, after: null, limit: 100, entryIds,
		}).success).toBe(false);
	});

	const hello: ClientControlMessage = {
		type: "hello", requestId: "request-hello", clientType: "cli", clientVersion: "0.1.0", lastKnownCursor: 0,
	};
	const restore = {
		entryId: testId("entry-1"),
		versionId: testId("version-1"),
		baseRevision: 2,
		op: "upsert",
		blobId: testId("blob-1"),
		encryptedMetadata: "ciphertext",
	} as const;

	const validMessages: ClientControlMessage[] = [
		hello,
		{ type: "detach_local_vault", requestId: "request-detach" },
		{
			type: "list_entry_states", requestId: "request-entry-states",
			sinceCursor: 12, targetCursor: 20,
			after: { updatedSeq: 14, entryId: testId("entry-1") },
			limit: 100,
		},
		{
			type: "list_entry_versions", requestId: "request-history",
			entryId: testId("entry-1"), before: null, limit: 100,
		},
		{
			type: "list_deleted_entries", requestId: "request-deleted",
			before: { deletedAt: 20, entryId: testId("entry-1") },
			limit: 25,
		},
		{ type: "restore_entry_version", requestId: "request-restore", ...restore },
		{ type: "restore_entry_versions", requestId: "request-restore-batch", restores: [restore] },
		{
			type: "commit_mutations", requestId: "request-commit",
			mutations: [{
				mutationId: testId("mutation-1"), entryId: testId("entry-1"),
				op: "delete", baseRevision: 1, blobId: null, encryptedMetadata: "ciphertext",
			}],
		},
		{ type: "watch_presence", entryIds: [testId("entry-1"), testId("entry-2")] },
		{
			type: "presence_update", entryId: testId("entry-1"),
			selection: { anchor: { line: 3, ch: 4 }, head: { line: 3, ch: 4 } },
		},
		{ type: "presence_clear" },
		{ type: "unwatch_presence" },
	];
	it.each(validMessages)("preserves every field of a valid $type message", message => {
		expect(parseClientControlMessage(structuredClone(message))).toEqual({ success: true, data: message });
	});

	it("rejects a negative hello cursor", () => {
		const parsed = parseClientControlMessage({ ...hello, lastKnownCursor: -1 });
		if (parsed.success) throw new Error("expected hello message to fail");
		expect(formatClientControlMessageError(parsed.error)).toContain("lastKnownCursor");
	});

	const upsert = {
		mutationId: testId("mutation-1"), entryId: testId("entry-1"),
		op: "upsert", baseRevision: 0, blobId: testId("blob-1"), encryptedMetadata: "ciphertext",
	};
	it.each([
		{ reason: "a blank entry id", mutation: { ...upsert, entryId: "   " }, field: "entryId" },
		{ reason: "an upsert without a blob id", mutation: { ...upsert, blobId: null }, field: "blobId" },
		{ reason: "a delete with a blob id", mutation: { ...upsert, op: "delete", baseRevision: 1 }, field: "blobId" },
	])("rejects $reason", ({ mutation, field }) => {
		const parsed = parseClientControlMessage({
			type: "commit_mutations", requestId: "request-commit", mutations: [mutation],
		});
		if (parsed.success) throw new Error("expected commit mutation to fail");
		expect(formatClientControlMessageError(parsed.error)).toContain(`mutations.0.${field}`);
	});

	it.each([
		{ type: "watch_presence", missing: "entryIds" },
		{ type: "presence_update", missing: "selection" },
	])("rejects $type without $missing", ({ type }) => {
		expect(parseClientControlMessage({ type, entryId: testId("entry-1") }).success).toBe(false);
	});
});

describe("commit request format", () => {
	const common = {
		entryId: testId("entry"), mutationId: testId("mutation"), op: "upsert",
		baseRevision: 0, encryptedMetadata: " " + envelope("sealed") + " ",
	};
	const v2 = { ...common, encryptedMetadata: envelope("legacy", 1), blobId: testId("whole") };
	const v3 = {
		...common, contentRef: { rootId: testId("root"), rootKind: "block" },
		transferId: testId("upload"),
	};
	const remove = { ...common, contentRef: null, op: "delete", baseRevision: 1 };
	const parse = (...mutations: unknown[]) => parseClientControlMessage({
		type: "commit_mutations", requestId: "batch", mutations,
	});

	it("chooses the batch format by field presence, preserving exact v3 ciphertext", () => {
		expect(parse(v2).success).toBe(true);
		expect(parse(v3, remove)).toMatchObject({ success: true, data: { mutations: [v3, remove] } });
		expect(parse(remove, v3).success).toBe(true);
		expect(parse({ ...remove, versionId: testId("history") }).success).toBe(true);
		expect(parse({ ...v2, op: "delete", blobId: null }).success).toBe(true);
		expect(parse(...Array(100).fill(v3)).success).toBe(true);
		expect(parse(...Array(101).fill(v3)).success).toBe(false);
	});

	it.each([
		"{", "[]", "null", "true", "123", JSON.stringify(envelope("double")), envelope("unsupported", 99),
		JSON.stringify({ version: "2", nonce: "a", ciphertext: "b" }),
		JSON.stringify({ nonce: "a", ciphertext: "b" }),
		...([1, 2].flatMap(version => [
			JSON.stringify({ version }), JSON.stringify({ version, nonce: "a", ciphertext: " " }),
			JSON.stringify({ version, nonce: null, ciphertext: "b" }),
		])),
	])("rejects an unknown or incomplete metadata envelope %# on both paths", encryptedMetadata => {
		expect(parse({ ...v2, encryptedMetadata }).success).toBe(false);
		expect(parse({ ...v3, encryptedMetadata }).success).toBe(false);
	});

	it.each([
		[v2, v3], [v3, v2], [remove, v2], [v2, remove],
		[{ ...remove, blobId: null }], [{ ...v2, ...v3 }], [{ ...v2, transferId: v3.transferId }],
		[{ ...v3, versionId: testId("version") }], [{ ...remove, transferId: v3.transferId }],
		[{ ...v3, contentRef: null }], [{ ...common, contentRef: { ...v3.contentRef, rootKind: "page" } }],
		[{ ...v3, contentRef: { ...v3.contentRef, rootKind: "whole" } }],
		[{ ...v2, encryptedMetadata: v3.encryptedMetadata }], [{ ...v3, encryptedMetadata: v2.encryptedMetadata }],
		[{ ...v3, encryptedMetadata: "a\0b" }], [{ ...v3, plaintext: "unexpected" }],
		[{ ...v3, contentRef: { ...v3.contentRef, blobId: v2.blobId } }],
		[{ ...v3, mutationId: " " + v3.mutationId }], [common],
	].map(mutations => ({ mutations })))("rejects ambiguous or incomplete batches %#", ({ mutations }) => {
		expect(parse(...mutations).success).toBe(false);
	});
});
