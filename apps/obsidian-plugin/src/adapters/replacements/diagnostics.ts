import type { DataAdapter } from "obsidian";
import type { DiagnosticSuite } from "../../app/diagnostics";
import {
  checkCopy, copyIfAbsent, withProbes, ProbeCleanupError, StorageCheckError, type CopyObservation,
} from "./files";

const expectedResults = {
  collision: "protected",
  install: "incoming",
  recovery: "original",
  edit: "edited",
} as const;

type Check = keyof typeof expectedResults;
type Observation = CopyObservation | typeof expectedResults[Check] | "checked" | "missing" | "declined" |
  "duplicate" | "error";
type Step = "setup" | "copy" | "stage" | "rename" | "publish" | "recover" | "verify" | "cleanup";

export interface ReplacementCheck {
  check: Check;
  expected: Observation;
  actual: Observation;
  step: Step;
  code?: string;
}

// Neither exception messages nor arbitrary provider codes are safe to export.
const knownCodes = new Set(["EACCES", "EEXIST", "EIO", "ENOENT", "ENOSPC", "ENOTDIR", "ENOTSUP", "EPERM", "EROFS", "EXDEV"]);

function errorCode(error: unknown): string | undefined {
  if (error instanceof StorageCheckError) return error.code;
  if (typeof error === "object" && error !== null && "code" in error &&
      typeof error.code === "string" && knownCodes.has(error.code)) return error.code;
  if (error instanceof Error && error.name === "QuotaExceededError") return "QuotaExceededError";
}

async function exercise(
  adapter: DataAdapter, result: ReplacementCheck, mode: "protected" | "checked",
): Promise<Observation> {
  if (result.check === "collision") {
    result.step = "copy";
    const observed = await checkCopy(adapter);
    if (observed !== "overwritten") return observed;
    return withProbes(adapter, async files => {
      const { live, stage } = files;
      const first = await files.write(stage, crypto.getRandomValues(new Uint8Array(32)));
      const second = await files.write(live, crypto.getRandomValues(new Uint8Array(32)));
      const copied = await copyIfAbsent(adapter, stage, live, "checked");
      if (await files.read(stage) !== first) return "unexpected";
      if (await files.read(live) !== second) return "overwritten";
      return copied ? "accepted" : "checked";
    });
  }
  return withProbes(adapter, async files => {
    const { live, stage, source } = files;
    const original = await files.write(live, crypto.getRandomValues(new Uint8Array(32)));
    result.step = "stage";
    const incoming = await files.write(stage, crypto.getRandomValues(new Uint8Array(64)));
    if (await files.read(stage) !== incoming) return "unexpected";

    // Simulate a save after checking the original but before moving it.
    const edited = result.check === "edit"
      ? await files.write(live, crypto.getRandomValues(new Uint8Array(32)), original)
      : undefined;
    result.step = "rename";
    if (await adapter.exists(source)) return "declined";
    await adapter.rename(live, source);
    if (await adapter.exists(live)) return "duplicate";
    const moved = await files.read(source);
    if (moved === null) return "missing";
    if (moved !== (edited ?? original)) return "unexpected";

    // An interrupted operation or a changed original calls for restoring
    // the captured bytes. All inputs and outputs are synthetic.
    const publish = result.check !== "recovery" && moved === original;
    result.step = publish ? "publish" : "recover";
    if (!await copyIfAbsent(adapter, publish ? stage : source, live, mode)) return "declined";
    result.step = "verify";
    const hash = await files.read(live);
    if (hash === null) return "missing";
    if (hash === incoming) return "incoming";
    if (hash === original) return "original";
    return hash === edited ? "edited" : "unexpected";
  });
}

async function runChecks(adapter: DataAdapter): Promise<ReplacementCheck[]> {
  const results: ReplacementCheck[] = [];
  let mode: "protected" | "checked" = "protected";
  for (const check of Object.keys(expectedResults) as Check[]) {
    const result: ReplacementCheck = { check, expected: expectedResults[check], actual: "error", step: "setup" };
    try {
      result.actual = await exercise(adapter, result, mode);
      if (check === "collision" && result.actual === "checked") mode = "checked";
    } catch (error) {
      if (error instanceof ProbeCleanupError) {
        result.step = "cleanup";
        result.code = errorCode(error.failure);
      } else {
        result.code = errorCode(error);
      }
    }
    results.push(result);
  }
  return results;
}

// Closing and immediately reopening the viewer shares the in-flight run.
const active = new WeakMap<DataAdapter, Promise<ReplacementCheck[]>>();

export function checkReplacements(adapter: DataAdapter): Promise<ReplacementCheck[]> {
  const current = active.get(adapter);
  if (current) return current;
  const run = runChecks(adapter).finally(() => active.delete(adapter));
  active.set(adapter, run);
  return run;
}

const names: Record<Check, string> = {
  collision: "Copy to an occupied path",
  install: "Install the new file",
  recovery: "Recover after interruption",
  edit: "Save just before replacement",
};

const observations: Record<Observation, string> = {
  protected: "Copy refused and existing file preserved",
  checked: "Native copy overwrites; guarded fallback preserved existing file",
  unavailable: "Could not copy to a vacant path",
  overwritten: "Existing file contents changed",
  accepted: "Copy reported success for an occupied path",
  unexpected: "Unexpected file contents",
  incoming: "New file contents match",
  original: "Original restored",
  edited: "Latest edit preserved",
  missing: "File missing",
  declined: "Destination already occupied",
  duplicate: "Original still present after the move",
  error: "Storage operation failed",
};

export const replacementDiagnostics: DiagnosticSuite = {
  name: "File replacement",
  async run(app) {
    const results = await checkReplacements(app.vault.adapter);
    return results.map(({ check, expected, actual, step, code }) => {
      const passed = expected === actual || (check === "collision" && actual === "checked");
      return {
        name: names[check],
        expected: observations[expected],
        actual: passed ? observations[expected] : observations[actual],
        detail: passed
          ? (actual === "checked" ? observations.checked : undefined)
          : [step, code].filter(Boolean).join(" · "),
      };
    });
  },
};
