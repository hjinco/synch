import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DataAdapter, Stat } from "obsidian";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { createTestPlugin } from "../../test-support/test-plugin";
import { checkReplacements, replacementDiagnostics } from "./diagnostics";
import { checkCopy, PROBES } from "./files";

async function diskAdapter() {
  const root = await mkdtemp(join(tmpdir(), "synch-probes-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const file = (name: string) => join(root, name);
  const info = async (name: string): Promise<Stat | null> => {
    try {
      const s = await stat(file(name));
      return { type: s.isDirectory() ? "folder" : "file", size: s.size, ctime: s.ctimeMs, mtime: s.mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  };
  const adapter = createTestPlugin().app.vault.adapter;
  Object.assign(adapter, {
    stat: info,
    exists: async name => (await info(name)) !== null,
    mkdir: async name => { await mkdir(file(name)); },
    readBinary: async name => Uint8Array.from(await readFile(file(name))).buffer,
    writeBinary: (name, bytes) => writeFile(file(name), new Uint8Array(bytes)),
    copy: (from, to) => copyFile(file(from), file(to), constants.COPYFILE_EXCL),
    rename: (from, to) => rename(file(from), file(to)),
    remove: name => rm(file(name)),
  } satisfies Partial<DataAdapter>);
  return { adapter, file };
}

describe("on-device attachment checks", () => {
  it("moves real files between directories, detects exclusive copies and leaves other files intact", async () => {
    const { adapter, file } = await diskAdapter();
    await mkdir(file(PROBES), { recursive: true });
    const existing = PROBES + "/pre-existing.bin";
    await writeFile(file(existing), "untouched");
    const move = vi.spyOn(adapter, "rename");
    const run = checkReplacements(adapter);
    expect(checkReplacements(adapter)).toBe(run);
    const results = await run;
    expect(results.map(r => r.actual)).toEqual(["protected", "incoming", "original", "edited"]);
    expect(move).toHaveBeenCalledTimes(3);
    expect(move.mock.calls.every(([from, to]) => from.startsWith(PROBES + "/live/") && to.startsWith(PROBES + "/"))).toBe(true);
    expect(await readFile(file(existing), "utf8")).toBe("untouched");
    expect((await readdir(file(PROBES))).sort()).toEqual(["live", "pre-existing.bin"]);
    expect(await readdir(file(PROBES + "/live"))).toEqual([]);
  });

  it("refuses to use a regular file as the reserved directory", async () => {
    const { adapter, file } = await diskAdapter();
    await writeFile(file(".synch"), "untouched");
    const results = await checkReplacements(adapter);
    expect(results.every(r => r.actual === "error" && r.code === "INVALID_DIRECTORY")).toBe(true);
    expect(await readFile(file(".synch"), "utf8")).toBe("untouched");
  });

  it("keeps unknown content and detects a move which leaves both names", async () => {
    const { app } = createTestPlugin();
    const adapter = app.vault.adapter;
    const load = vi.spyOn(app, "loadLocalStorage");
    const save = vi.spyOn(app, "saveLocalStorage");
    let changed = "";
    vi.spyOn(adapter, "rename").mockImplementationOnce(async (from, to) => {
      await adapter.copy(from, to);
      changed = to;
      await adapter.writeBinary(to, Uint8Array.of(42).buffer);
    });
    const results = await checkReplacements(adapter);
    expect(results[1]).toMatchObject({ check: "install", expected: "incoming", actual: "duplicate", step: "rename" });
    expect(new Uint8Array(await adapter.readBinary(changed))).toEqual(Uint8Array.of(42));
    expect(load).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("reports failed cleanup and still cleans the other scratch files", async () => {
    const adapter = createTestPlugin().app.vault.adapter;
    vi.spyOn(adapter, "remove").mockRejectedValueOnce(Object.assign(new Error("read-only"), { code: "EROFS" }));
    const results = await checkReplacements(adapter);
    expect(results[0]).toMatchObject({ check: "collision", actual: "error", step: "cleanup", code: "EROFS" });
    expect(results.slice(1).every(r => r.expected === r.actual)).toBe(true);
    expect((await adapter.list(PROBES)).files).toEqual([]);
    expect((await adapter.list(PROBES + "/live")).files).toHaveLength(1);
  });

  it("verifies and passes the guarded fallback when native copy overwrites occupied paths", async () => {
    const { app } = createTestPlugin();
    const adapter = app.vault.adapter;
    vi.spyOn(adapter, "copy").mockImplementation(async (from, to) => {
      await adapter.writeBinary(to, await adapter.readBinary(from));
    });
    const results = await checkReplacements(adapter);
    expect(results.map(r => r.actual)).toEqual(["checked", "incoming", "original", "edited"]);
    const report = await replacementDiagnostics.run(app);
    expect(report.every(r => r.expected === r.actual)).toBe(true);
    expect(report[0].detail).toBe("Native copy overwrites; guarded fallback preserved existing file");
    expect(report.slice(1).every(r => r.detail === undefined)).toBe(true);
    expect((await adapter.list(PROBES)).files).toEqual([]);
    expect((await adapter.list(PROBES + "/live")).files).toEqual([]);
  });

  it("reports unexpected when copy corrupts an occupied destination instead of copying source bytes", async () => {
    const { app } = createTestPlugin();
    const adapter = app.vault.adapter;
    const copy = adapter.copy.bind(adapter);
    vi.spyOn(adapter, "copy").mockImplementation(async (from, to) => {
      if (await adapter.exists(to)) {
        await adapter.writeBinary(to, Uint8Array.of(9, 9, 9).buffer);
        return;
      }
      await copy(from, to);
    });
    expect(await checkCopy(adapter)).toBe("unexpected");
  });
});
