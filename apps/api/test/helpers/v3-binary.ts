import { expect } from "vitest";
import { digest, id, mutation, type Plan } from "./v3-client";
import type { TestSocket } from "./v3-socket";

export function binaryFrame(header: unknown, body: Uint8Array, opcode = 1) {
  const json = new TextEncoder().encode(JSON.stringify(header));
  const bytes = new Uint8Array(3 + json.length + body.length);
  bytes[0] = opcode;
  bytes[1] = json.length >>> 8;
  bytes[2] = json.length & 255;
  bytes.set(json, 3);
  bytes.set(body, 3 + json.length);
  return bytes.buffer;
}

export async function uploadFrame(
  input: Plan,
  requestId: string,
  encryptedMetadata = mutation(input).encryptedMetadata,
  reuseRoot = false,
) {
  const { root, ...identity } = input;
  const header = {
    ...identity,
    rootId: root.blobId,
    sizeBytes: root.sizeBytes,
    requestId,
    encryptedMetadata,
    reuseRoot,
    checksum: reuseRoot ? undefined : await digest(root),
  };
  return binaryFrame(header, reuseRoot ? new Uint8Array() : root.bytes);
}

export function decodeDownload(frame: ArrayBuffer) {
  const bytes = new Uint8Array(frame);
  expect(bytes[0]).toBe(2);
  const offset = 3 + (bytes[1] << 8) + bytes[2];
  const header = JSON.parse(
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(3, offset)),
  );
  expect(Object.keys(header).sort()).toEqual([
    "entryId",
    "requestId",
    "revision",
    "rootId",
    "sizeBytes",
  ]);
  expect(bytes.length - offset).toBe(header.sizeBytes);
  return { ...header, type: "object_data", bytes: bytes.subarray(offset) };
}

export async function publish(socket: TestSocket, input: Plan, metadata?: string, reuse = false) {
  const requestId = id();
  socket.sendBinary(await uploadFrame(input, requestId, metadata, reuse));
  const message = await socket.next((m) => m.requestId === requestId || m.type === "session_error");
  expect(message.requestId).toBe(requestId);
  expect(message.type).toBe("put_block_commit_result");
  return message.result;
}

export function download(socket: TestSocket, { root, entryId }: Plan, revision = 1) {
  return socket.request("get_object", { rootId: root.blobId, entryId, revision });
}
