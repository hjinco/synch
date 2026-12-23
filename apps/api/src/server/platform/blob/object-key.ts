import { uuid } from "../uuid";

const directories = { block: "blocks", manifest: "manifests", page: "pages" } as const;

/** Legacy keys have no generation. Each new physical allocation has its own key. */
export function blobObjectKey(
  vaultId: string,
  blobId: string,
  physical?: { kind: keyof typeof directories; generation: string },
): string {
  if (!physical) return `${blobObjectKeyPrefix(vaultId)}${blobId}`;
  return `${uuid.parse(vaultId)}/v3/${directories[physical.kind]}/${uuid.parse(blobId)}/${uuid.parse(physical.generation)}`;
}

export function blobObjectKeyPrefix(vaultId: string): string {
  return `${vaultId}/`;
}
