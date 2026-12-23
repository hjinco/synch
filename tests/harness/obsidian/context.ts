import { createHash } from "node:crypto";
import type { snapshotSetup } from "../snapshot";

export interface Context {
  setup: ReturnType<typeof snapshotSetup>;
  protocol: "v2" | "v3";
  mobile: boolean;
  baseUrl: () => string;
}

export type Replica = Awaited<ReturnType<Context["setup"]>>;
export const MiB = 1024 ** 2;
export const path = "sample.png";
export const changes = ["growth", "truncation", "replacement"];
export function newBytes(change: string) {
  return new Uint8Array(change === "growth" ? 7 : change === "truncation" ? 0 : 3).fill(1);
}
export const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const settings = ".obsidian/app.json";
export const encode = (value: string) => new TextEncoder().encode(value);
export async function moveNote(replica: Replica, from: string, to: string, bytes: Uint8Array) {
  const adapter = replica.vault.adapter;
  await replica.vault.save(to, bytes);
  await replica.vault.remove(from);
  await replica.device.change({
    operation: "rename",
    oldPath: from,
    path: to,
    fromIncluded: true,
    file: {
      stat: await adapter.statFile(to),
      currentStat: () => adapter.statFile(to),
      readBytes: () => adapter.readBytes(to),
    },
  });
}
