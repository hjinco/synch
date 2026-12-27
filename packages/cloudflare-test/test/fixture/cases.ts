import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "bun:test";
import { env } from "cloudflare:workers";

const steps: string[] = [];

describe("cleanup", () => {
  beforeEach(() => { steps.push("before"); });
  afterEach(() => { steps.push("after"); });
  it("reports both failures", { timeout: 1000 }, () => {
    vi.useFakeTimers();
    onTestFinished(() => { steps.push("first"); });
    onTestFinished(() => {
      steps.push("second");
      throw new Error("cleanup failure");
    });
    expect(10, "assertion detail").toBe(11);
  });
});

it("keeps running after failure", () => {
  expect(steps).toEqual(["before", "after", "second", "first"]);
  expect(Date.now()).toBeGreaterThan(0);
});

it("reports unhandled rejections", () => {
  void Promise.reject(new Error("unhandled failure"));
});

it("times out without blocking the next case", { timeout: 50 }, async () => {
  await new Promise(resolve => setTimeout(resolve, 1_000));
});

it.each([1, 2])("uses migrated D1 %i", async id => {
  const db = (env as { DB: D1Database }).DB;
  await db.prepare("INSERT INTO sample VALUES (?)").bind(id).run();
  expect(await db.prepare("SELECT id FROM sample WHERE id = ?").bind(id).first("id")).toBe(id);
});
