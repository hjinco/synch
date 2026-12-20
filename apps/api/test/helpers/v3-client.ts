import { envelope } from "./metadata-envelope";
import { expect } from "vitest";
import type { createApiRequest } from "./api-client";

export type ApiRequest = ReturnType<typeof createApiRequest>;
export type TransferClient = ReturnType<typeof transferClient>;

export const id = () => crypto.randomUUID();
export function object(kind: "block" | "page" | "manifest" = "block", sizeBytes = 48) {
  // Give equal-sized objects distinct contents, stable across every retry.
  const blobId = id();
  const bytes = new Uint8Array(sizeBytes);
  Buffer.from(bytes.buffer).fill(Buffer.from(blobId.replaceAll("-", ""), "hex"));
  return { kind, blobId, sizeBytes, bytes };
}
export type TestObject = ReturnType<typeof object>;

export function child(
  { blobId, kind, sizeBytes }: TestObject,
  intent: "reuse" | "new" = "new",
  pageMembers?: number,
) {
  return { blobId, kind, sizeBytes, intent, pageMembers };
}

export function plan(root = object(), entryId: string = id(), baseRevision = 0) {
  return { root, transferId: id(), mutationId: id(), entryId, baseRevision };
}
export type Plan = ReturnType<typeof plan>;

export function mutation({ entryId, mutationId, baseRevision, transferId, root }: Plan) {
  return {
    entryId,
    mutationId,
    baseRevision,
    transferId,
    op: "upsert",
    encryptedMetadata: envelope("sealed-" + mutationId),
    contentRef: { rootKind: root.kind, rootId: root.blobId },
  };
}

export async function digest(block: TestObject) {
  const hash = await crypto.subtle.digest("SHA-256", block.bytes);
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const batchHeaders = { "content-type": "application/octet-stream" };

export async function batchTable(items: Plan[], version: 1 | 2) {
  const header = Buffer.alloc(6);
  header.write(version === 2 ? "SBT2" : "SBT1");
  header.writeUInt16BE(items.length, 4);
  const descriptors = await Promise.all(
    items.map(async ({ transferId, mutationId, entryId, baseRevision, root }) => {
      const size = Buffer.alloc(12);
      size.writeBigUInt64BE(BigInt(baseRevision));
      size.writeUInt32BE(root.sizeBytes, 8);
      return Buffer.concat([
        ...[transferId, mutationId, entryId, root.blobId].map((id) =>
          Buffer.from(id.replaceAll("-", ""), "hex"),
        ),
        size,
        Buffer.from(await digest(root), "hex"),
      ]);
    }),
  );
  return Buffer.concat([header, ...descriptors]);
}

export async function batchBody(items: Plan[], version: 1 | 2 = 1) {
  return Buffer.concat([await batchTable(items, version), ...items.map((item) => item.root.bytes)]);
}

export async function beginHeaders(
  input: Plan,
  memberKind?: "block" | "page",
  count = 0,
  reuse = false,
) {
  const { entryId, baseRevision, mutationId, root } = input;
  return {
    "x-synch-entry-id": entryId,
    "x-synch-mutation-id": mutationId,
    "x-synch-base-revision": String(baseRevision),
    "x-synch-root-kind": root.kind,
    "x-synch-root-id": root.blobId,
    "x-synch-cipher-bytes": String(root.sizeBytes),
    "x-synch-expected-members": String(count),
    "x-synch-reuse-root": String(reuse),
    ...(memberKind ? { "x-synch-member-kind": memberKind } : {}),
    ...(root.kind === "block" && !reuse ? { "x-synch-cipher-sha256": await digest(root) } : {}),
  };
}

export function transferClient(request: ApiRequest, token: string) {
  function send(
    path: string,
    method = "GET",
    body?: BodyInit,
    headers: Record<string, string> = {},
  ) {
    const init = {
      method,
      body,
      headers: { authorization: `Bearer ${token}`, ...headers },
      ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
    };
    return request(`/v1/sync/${path}`, init);
  }
  const transfer = ({ transferId }: Plan) => `transfers/${transferId}`;
  return {
    send,
    async batch(...items: Plan[]) {
      return send("transfers/batch", "PUT", await batchBody(items), batchHeaders);
    },
    async streamBatch(...items: Plan[]) {
      const table = await batchTable(items, 2);
      let index = 0;
      const body = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(table);
        },
        pull(c) {
          if (index === items.length) c.close();
          else c.enqueue(items[index++].root.bytes);
        },
      });
      return send("transfers/batch", "PUT", body, batchHeaders);
    },
    getBatch(items: { entryId: string; rootId: string; revision: number }[]) {
      return send("roots/batch", "POST", JSON.stringify({ items }), {
        "content-type": "application/json",
      });
    },
    async begin(input: Plan, memberKind?: "block" | "page", count = 0, reuse = false) {
      const body = input.root.kind === "block" && !reuse ? input.root.bytes : undefined;
      return send(
        transfer(input),
        "PUT",
        body,
        await beginHeaders(input, memberKind, count, reuse),
      );
    },
    declare(
      input: Plan,
      children: ReturnType<typeof child>[],
      parent = input.root.blobId,
      batch = 0,
    ) {
      return send(
        `${transfer(input)}/members/${parent}/${batch}`,
        "PUT",
        JSON.stringify({ children }),
      );
    },
    async put(input: Plan, block: TestObject, pageId?: string) {
      const suffix = pageId ? `?pageId=${pageId}` : "";
      return send(`${transfer(input)}/objects/${block.blobId}${suffix}`, "PUT", block.bytes, {
        "x-synch-object-kind": block.kind,
        "x-synch-cipher-bytes": String(block.sizeBytes),
        "x-synch-cipher-sha256": await digest(block),
      });
    },
    status: (input: Plan, query = "") => send(transfer(input) + query),
    seal: (input: Plan) => send(transfer(input) + "/seal", "POST"),
    cancel: (input: Plan) => send(transfer(input), "DELETE"),
    renew: (input: Plan) => send(transfer(input) + "/renew", "POST"),
    direct: (rootId: string, entryId: string, revision: number) =>
      send(`roots/${rootId}/objects/${rootId}?entryId=${entryId}&revision=${revision}`),
  };
}

export async function json(response: Promise<Response>, status = 200) {
  const res = await response;
  const body = await res.json();
  expect(res.headers.get("cache-control")).toBe("private, no-store");
  expect(res.status, JSON.stringify(body)).toBe(status);
  expect(JSON.stringify(body)).not.toMatch(
    /generation|storageKey|cipherSha256|ioUntil|requestHash/i,
  );
  return body;
}

export function manifestReader(client: TransferClient, rootId: string, readId: string = id()) {
  const path = "roots/" + rootId;
  const lease = path + "/reads/" + readId;
  return {
    readId,
    acquire: (entryId: string, revision: number) =>
      client.send(lease, "PUT", JSON.stringify({ entryId, revision })),
    release: () => client.send(lease, "DELETE"),
    members(parentId?: string, after?: string) {
      const query = new URLSearchParams({ readId });
      if (parentId) query.set("parentId", parentId);
      if (after) query.set("after", after);
      return client.send(path + "/members?" + query);
    },
    get(objectId: string, pageId?: string) {
      const suffix = pageId ? "&pageId=" + pageId : "";
      return client.send(path + "/objects/" + objectId + "?readId=" + readId + suffix);
    },
  };
}

export async function expectCiphertext(response: Promise<Response>, expected: TestObject) {
  const result = await response;
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toBe("application/octet-stream");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  // Bun streams HTTP/1.1 bodies using chunked framing. A response must
  // specify exactly one framing mechanism and deliver the expected bytes.
  const length = result.headers.get("content-length");
  if (length === null) expect(result.headers.get("transfer-encoding")).toBe("chunked");
  else {
    expect(length).toBe(String(expected.sizeBytes));
    expect(result.headers.has("transfer-encoding")).toBe(false);
  }
  const bytes = new Uint8Array(await result.arrayBuffer());
  expect(bytes.length).toBe(expected.sizeBytes);
  expect(await digest({ ...expected, bytes })).toBe(await digest(expected));
}
