import { expect, it } from "vitest";
import { SyncEngine } from "./index";

it("keeps new notifications and retries only unfinished work", () => {
  const engine = new SyncEngine();
  engine.dispatch("start");
  engine.queue("pull");
  engine.queue("push");
  engine.beginBatch();
  expect(engine.nextWork()).toEqual({ kind: "pull" });
  engine.applyResult(engine.generation, { kind: "pull" });
  engine.queue("push");
  engine.requeue();
  engine.beginBatch();
  expect(engine.nextWork()).toEqual({ kind: "push", priorityEntryIds: [] });

  engine.queue("pull");
  engine.applyResult(engine.generation, { kind: "push", hasMore: false, shouldPullAfterPush: false });
  expect(engine.nextWork()).toBeNull();
  expect(engine.hasPending("pull")).toBe(true);
});

it("ignores a previous session's completion after a restart", () => {
  const engine = new SyncEngine();
  engine.dispatch("start");
  const oldRun = engine.generation;
  engine.queue("pull");
  engine.beginBatch();
  engine.requeue(["owner"]);
  engine.dispatch("stop");
  engine.dispatch("start");
  engine.queue("push");
  engine.beginBatch();
  engine.applyResult(oldRun, { kind: "push", hasMore: true, shouldPullAfterPush: true });
  expect(engine.nextWork()).toEqual({ kind: "push", priorityEntryIds: [] });
  expect(engine.hasPending()).toBe(false);
});

it("keeps a follow-up pull in the active batch while another push waits", () => {
  const engine = new SyncEngine();
  engine.dispatch("start");
  engine.queue("push");
  engine.beginBatch();
  engine.applyResult(engine.generation, { kind: "push", hasMore: true, shouldPullAfterPush: true });
  expect(engine.nextWork()).toEqual({ kind: "pull" });
  expect(engine.hasPending("push")).toBe(true);
});
