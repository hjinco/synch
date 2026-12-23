// The public profile uses ms and MiB/s. Only the worker and the integration
// bandwidth adapter consume bytes/s. Keep the conversion in one place.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const MiB = 1024 ** 2;
const root = fileURLToPath(new URL("../../", import.meta.url));
const link = (afterMs: number, uploadMiBps: number, downloadMiBps: number) => ({
  afterMs,
  uploadMiBps,
  downloadMiBps,
});

export const networks = {
  local: { rttMs: 0, links: [link(0, 1024, 1024)] },
  broadband: { rttMs: 20, links: [link(0, 20, 100)] },
  satellite: { rttMs: 600, links: [link(0, 20, 100)] },
  mobile: { rttMs: 120, links: [link(0, 2, 10)] },
  unstable: { rttMs: 40, links: [link(0, 2, 2), link(1000, 0.5, 0.5), link(2500, 4, 4)] },
};
export const disks = {
  memory: { statMs: 0, readMs: 0, writeMs: 0, bandwidthMiBps: 4096 },
  fast: { statMs: 0.05, readMs: 0.2, writeMs: 0.5, bandwidthMiBps: 500 },
  slow: { statMs: 0.5, readMs: 4, writeMs: 8, bandwidthMiBps: 40 },
};
export const defaultMemoryMiB = 512;
export type Network = keyof typeof networks;
export type Disk = keyof typeof disks;
export type Profile = {
  version: 1;
  seed?: number;
  network: {
    rttMs: number;
    jitterMs?: number;
    links: (
      | (ReturnType<typeof link> & { rttMs?: number; offline?: never })
      | { afterMs: number; offline: true }
    )[];
  };
  disk: (typeof disks)[Disk] & {
    readMiBps?: number;
    writeMiBps?: number;
    queueDepth?: number;
    iops?: number;
  };
  memoryMiB: number;
  server?: { requestLimit: number; processingMs: number; storageMs: number };
  memory?: { capacityMiB: number; pressureMiB: number; failAt?: number };
};

const presets = {
  desktop: { network: "broadband", disk: "fast" },
  local: { network: "local", disk: "fast" },
  mobile: { network: "mobile", disk: "fast" },
  "low-end-mobile": { network: "mobile", disk: "slow", memoryMiB: 128 },
  satellite: { network: "satellite", disk: "fast" },
  unstable: { network: "unstable", disk: "fast" },
  "slow-disk": { network: "broadband", disk: "slow" },
} satisfies Record<string, { network: Network; disk: Disk; memoryMiB?: number }>;

export function choice<T extends object>(map: T, value: string, name: string): keyof T & string {
  if (typeof value !== "string" || !Object.hasOwn(map, value))
    throw new Error(`Unknown ${name} ${value}. Choose ${Object.keys(map).join(", ")}`);
  return value as keyof T & string;
}

function fields(value: unknown, name: string, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid ${name}`);
  for (const key of Object.keys(value))
    if (!allowed.includes(key)) throw new Error(`Unknown ${name} field ${key}`);
  return value as Record<string, unknown>;
}

function number(
  value: unknown,
  name: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
  integer = false,
) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isSafeInteger(value))
  ) {
    throw new Error(
      `Invalid ${name}. Expected ${integer ? "an integer" : "a number"} in ${min}..${max}`,
    );
  }
  return value;
}
const rate = (value: unknown, name: string) =>
  number(value, name, 1 / MiB, Number.MAX_SAFE_INTEGER / MiB);

function parseNetwork(value: unknown): Profile["network"] {
  if (typeof value === "string")
    return structuredClone(networks[choice(networks, value, "network")]);
  const data = fields(value, "network", ["rttMs", "links", "jitterMs"]);
  if (!Array.isArray(data.links) || !data.links.length || data.links.length > 256)
    throw new Error("Expected 1..256 network links");
  let previous = -1;
  const links = data.links.map((raw, index) => {
    const step = fields(raw, "link", [
      "afterMs",
      "uploadMiBps",
      "downloadMiBps",
      "rttMs",
      "offline",
    ]);
    const after = number(step.afterMs, "afterMs", 0, Number.MAX_SAFE_INTEGER, true);
    if ((index === 0 && after !== 0) || after <= previous)
      throw new Error("Links must start at 0 and increase in time");
    previous = after;
    if (step.offline !== undefined) {
      if (step.offline !== true || Object.keys(step).length !== 2)
        throw new Error("Offline links require only afterMs and offline=true");
      return { afterMs: after, offline: true as const };
    }
    return {
      ...link(
        after,
        rate(step.uploadMiBps, "uploadMiBps"),
        rate(step.downloadMiBps, "downloadMiBps"),
      ),
      ...(step.rttMs === undefined ? {} : { rttMs: number(step.rttMs, "link.rttMs") }),
    };
  });
  if (links.at(-1)?.offline) throw new Error("The final link must reconnect");
  return {
    rttMs: number(data.rttMs, "rttMs"),
    links,
    ...(data.jitterMs === undefined ? {} : { jitterMs: number(data.jitterMs, "jitterMs") }),
  };
}

function parseDisk(value: unknown): Profile["disk"] {
  if (typeof value === "string") return { ...disks[choice(disks, value, "disk")] };
  const disk = fields(value, "disk", [
    "statMs",
    "readMs",
    "writeMs",
    "bandwidthMiBps",
    "readMiBps",
    "writeMiBps",
    "queueDepth",
    "iops",
  ]);
  return {
    statMs: number(disk.statMs, "statMs"),
    readMs: number(disk.readMs, "readMs"),
    writeMs: number(disk.writeMs, "writeMs"),
    bandwidthMiBps: rate(disk.bandwidthMiBps, "bandwidthMiBps"),
    ...(disk.readMiBps === undefined ? {} : { readMiBps: rate(disk.readMiBps, "readMiBps") }),
    ...(disk.writeMiBps === undefined ? {} : { writeMiBps: rate(disk.writeMiBps, "writeMiBps") }),
    ...(disk.queueDepth === undefined
      ? {}
      : { queueDepth: number(disk.queueDepth, "queueDepth", 1, 1024, true) }),
    ...(disk.iops === undefined ? {} : { iops: number(disk.iops, "iops", 1, 1_000_000, true) }),
  };
}

function parseServer(value: unknown) {
  const server = fields(value, "server", ["requestLimit", "processingMs", "storageMs"]);
  return {
    requestLimit: number(server.requestLimit, "requestLimit", 1, 4096, true),
    processingMs:
      server.processingMs === undefined ? 0 : number(server.processingMs, "processingMs"),
    storageMs: server.storageMs === undefined ? 0 : number(server.storageMs, "storageMs"),
  };
}

function parseMemory(value: unknown) {
  const memory = fields(value, "memory", ["capacityMiB", "pressureMiB", "failAt"]);
  const capacityMiB = number(memory.capacityMiB, "capacityMiB", 1, 1_048_576, true);
  return {
    capacityMiB,
    pressureMiB:
      memory.pressureMiB === undefined
        ? 0
        : number(memory.pressureMiB, "pressureMiB", 0, capacityMiB, true),
    ...(memory.failAt === undefined
      ? {}
      : { failAt: number(memory.failAt, "failAt", 1, Number.MAX_SAFE_INTEGER, true) }),
  };
}

// Construct in canonical order. Never resolve file paths while reading a report.
export function parseProfile(value: unknown): Profile {
  const data = fields(value, "profile", [
    "version",
    "network",
    "disk",
    "memoryMiB",
    "seed",
    "memory",
    "server",
  ]);
  if (data.version !== 1) throw new Error("Expected environment profile version 1");
  return {
    version: 1,
    ...(data.seed === undefined ? {} : { seed: number(data.seed, "seed", 0, 0xffffffff, true) }),
    network: parseNetwork(data.network),
    disk: parseDisk(data.disk),
    ...(data.server === undefined ? {} : { server: parseServer(data.server) }),
    ...(data.memory === undefined ? {} : { memory: parseMemory(data.memory) }),
    memoryMiB:
      data.memoryMiB === undefined
        ? defaultMemoryMiB
        : number(data.memoryMiB, "memoryMiB", 32, 1024, true),
  };
}

export function loadProfile(source: string): Profile {
  if (!source.endsWith(".json"))
    return parseProfile({ version: 1, ...presets[choice(presets, source, "profile")] });
  let file = resolve(root, source);
  // Keep recorded commands using the original built-in profile paths valid.
  const legacy = resolve(root, "benchmarks/sync/environments");
  if (dirname(file) === legacy && !existsSync(file)) {
    file = resolve(root, "simulation/environments", basename(file));
  }
  return parseProfile(JSON.parse(readFileSync(file, "utf8")));
}

export function fingerprint(profile: Profile) {
  return createHash("sha256").update(JSON.stringify(profile)).digest("hex");
}

export function seedOverride(value?: string) {
  if (value === undefined) return;
  if (!/^[0-9]+$/.test(value)) throw new Error("--seed requires an unsigned decimal integer");
  return number(Number(value), "seed", 0, 0xffffffff, true);
}

export function resolveProfile(
  base: Profile,
  overrides: { network?: string; disk?: string; memoryMiB?: number; seed?: number },
) {
  return parseProfile({
    ...base,
    seed: overrides.seed ?? base.seed,
    network: overrides.network ?? base.network,
    disk: overrides.disk ?? base.disk,
    memoryMiB: overrides.memoryMiB ?? base.memoryMiB,
  });
}

function label<T extends object>(choices: T, value: unknown): keyof T | "custom" {
  return (
    (Object.keys(choices) as (keyof T)[]).find((key) => isDeepStrictEqual(choices[key], value)) ??
    "custom"
  );
}

export function profileLabels(profile: Profile) {
  return { network: label(networks, profile.network), disk: label(disks, profile.disk) };
}

export function workerNetwork(network: Profile["network"]) {
  return {
    rttMs: network.rttMs,
    ...(network.jitterMs === undefined ? {} : { jitterMs: network.jitterMs }),
    links: network.links.map((step) =>
      step.offline
        ? { afterMs: step.afterMs, offline: true, upload: 1, download: 1 }
        : {
            afterMs: step.afterMs,
            upload: Math.round(step.uploadMiBps * MiB),
            download: Math.round(step.downloadMiBps * MiB),
            ...(step.rttMs === undefined ? {} : { rttMs: step.rttMs }),
          },
    ),
  };
}

export function workerEnvironment({ network, disk, seed, memory, server }: Profile) {
  const diskModel = {
    ...(disk.readMiBps === undefined
      ? {}
      : { readBytesPerSecond: Math.round(disk.readMiBps * MiB) }),
    ...(disk.writeMiBps === undefined
      ? {}
      : { writeBytesPerSecond: Math.round(disk.writeMiBps * MiB) }),
    ...(disk.queueDepth === undefined ? {} : { queueDepth: disk.queueDepth }),
    ...(disk.iops === undefined ? {} : { iops: disk.iops }),
  };
  return {
    ...workerNetwork(network),
    ...(seed === undefined ? {} : { seed }),
    statMs: disk.statMs,
    readMs: disk.readMs,
    writeMs: disk.writeMs,
    diskBytesPerSecond: Math.round(disk.bandwidthMiBps * MiB),
    ...(Object.keys(diskModel).length ? { diskModel } : {}),
    ...(server ? { server } : {}),
    ...(memory
      ? {
          memory: {
            capacityBytes: memory.capacityMiB * MiB,
            pressureBytes: memory.pressureMiB * MiB,
            ...(memory.failAt === undefined ? {} : { failAt: memory.failAt }),
          },
        }
      : {}),
  };
}
