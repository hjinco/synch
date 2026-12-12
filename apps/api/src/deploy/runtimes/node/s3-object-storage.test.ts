import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { S3BlobObjectStorage, s3DeleteResultErrorKeys } from "./s3-object-storage";

describe("S3BlobObjectStorage.upload", () => {
	function storage() {
		return new S3BlobObjectStorage({
			endpoint: "http://localhost:9000",
			bucket: "test",
			accessKeyId: "test",
			secretAccessKey: "test",
		});
	}

	afterEach(() => { vi.unstubAllGlobals(); });

	it.each([2, 4])("does not send a %i-byte body when 3 bytes were declared", async (size) => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const body = new Response(new Uint8Array(size)).body!;
		await expect(storage().upload("vault/blob", body, 3)).resolves.toEqual({ size: 0, sizeMismatch: true });
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("sends the verified bytes unchanged in a single PUT", async () => {
		const fetchMock = vi.fn(async (request: Request) => {
			expect(request.method).toBe("PUT");
			expect(request.url).toBe("http://localhost:9000/test/vault/blob");
			expect(new Uint8Array(await request.arrayBuffer())).toEqual(new Uint8Array([0, 128, 255]));
			return new Response(null);
		});
		vi.stubGlobal("fetch", fetchMock);
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array([0, 128]));
				controller.enqueue(new Uint8Array([255]));
				controller.close();
			},
		});
		await expect(storage().upload("vault/blob", body, 3)).resolves.toEqual({ size: 3, sizeMismatch: false });
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("settles an interrupted input without issuing an S3 upload", async () => {
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);
		const error = new Error("connection reset");
		const body = new ReadableStream<Uint8Array>({ start(c) { c.error(error); } });
		await expect(storage().upload("vault/blob", body, 3)).rejects.toBe(error);
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("S3BlobObjectStorage", () => {
	it("rejects traversal keys before issuing a request", async () => {
		const storage = new S3BlobObjectStorage({
			endpoint: "http://localhost:9000",
			bucket: "test",
			accessKeyId: "test",
			secretAccessKey: "test",
		});
		await expect(
			storage.download("vault-1/../vault-2/blob-secret"),
		).rejects.toThrow(/must not contain "\." or "\.\." segments/);
	});

	it("extracts failed keys from a DeleteObjects result", () => {
		expect(
			s3DeleteResultErrorKeys(
				`<DeleteResult>
					<Deleted><Key>vault-1/ok</Key></Deleted>
					<Error><Key>vault-1/failed</Key><Code>AccessDenied</Code></Error>
					<Error><Key>vault-1/also-failed</Key><Code>InternalError</Code></Error>
				</DeleteResult>`,
			),
		).toEqual(["vault-1/failed", "vault-1/also-failed"]);
	});

	it("sends the request body checksum for bulk deletes", async () => {
		const fetchMock = vi.fn(async (request: Request) => {
			const body = await request.text();
			expect(request.headers.get("content-md5")).toBe(
				createHash("md5").update(body).digest("base64"),
			);
			return new Response("<DeleteResult />");
		});
		vi.stubGlobal("fetch", fetchMock);

		try {
			const storage = new S3BlobObjectStorage({
				endpoint: "http://localhost:9000",
				bucket: "test",
				accessKeyId: "test",
				secretAccessKey: "test",
			});
			await expect(storage.deleteMany(["vault-1/blob-1"])).resolves.toEqual({
				failedKeys: [],
			});
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
