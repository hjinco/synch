import type { VaultIO } from "./files";

export type BlobFetch = ReturnType<typeof remoteHosts>["config"]["blobs"];
export type ConfigIO = ReturnType<typeof remoteHosts>["config"];
export type HistoryIO = ReturnType<typeof remoteHosts>["history"];

export function remoteHosts({ keys, writes, authorize, download, content }: VaultIO) {
  const blobs = { authorize, download, hash: content.hash };
  return {
    config: {
      ...keys, blobs,
      suppress: (path: string) => writes.suppress([path]),
      remove: writes.remove,
      create: (path: string, bytes: Uint8Array) => writes.create(path, bytes, content.uuid()),
      write: writes.write,
    },
    history: {
      ...keys, blobs,
      text(bytes: Uint8Array) {
        try {
          return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          return null;
        }
      },
    },
  };
}
