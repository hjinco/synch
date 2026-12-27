import { expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

async function run(...args: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "synch-cloudflare-test-"));
  try {
    const child = Bun.spawn([
      process.execPath, "--no-env-file", "test", "--no-orphans", "--parallel=1", "--no-isolate",
      "--preload", "./test/fixture/setup.ts", "./test/fixture/cases.ts", ...args,
    ], {
      cwd: resolve(import.meta.dirname, ".."),
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, NO_COLOR: "1", TMPDIR: dir, TMP: dir, TEMP: dir },
    });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    const leftovers = (await readdir(dir)).filter(name => name.startsWith("miniflare-"));
    return { code, output: stdout + stderr, leftovers };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("reports workerd failures and runs cleanup before the next case", async () => {
  const { code, output, leftovers } = await run();
  expect(output).toContain("assertion detail");
  expect(output).toMatch(/test\/fixture\/cases.ts:\d+:\d+/);
  expect(output).toContain("cleanup failure");
  expect(output).toContain("unhandled failure");
  expect(output).toContain("timed out after 50ms");
  expect(output).toContain("(pass) uses migrated D1 1");
  expect(output).toContain("(pass) keeps running after failure");
  expect(output).toContain("3 pass");
  expect(output).toContain("3 fail");
  expect(code).toBe(1);
  expect(leftovers).toEqual([]);
}, 20_000);

test("Bun filters individual parameterized cases before execution", async () => {
  const { code, output } = await run("-t", "uses migrated D1 2");
  expect(output).toContain("(pass) uses migrated D1 2");
  expect(output).toContain("1 pass");
  expect(code).toBe(0);
}, 20_000);

test("files on the same Bun worker have separate D1 storage", async () => {
  const { code, output, leftovers } = await run("./test/fixture/isolated.ts", "-t", "uses migrated D1 2|has a fresh");
  expect(output).toContain("2 pass");
  expect(code).toBe(0);
  expect(leftovers).toEqual([]);
}, 20_000);

test("a fully filtered file releases its Miniflare storage", async () => {
  const { code, output, leftovers } = await run("-t", "does not match any case");
  expect(output).toContain("matched 0 tests");
  expect(code).toBe(1);
  expect(leftovers).toEqual([]);
}, 20_000);
