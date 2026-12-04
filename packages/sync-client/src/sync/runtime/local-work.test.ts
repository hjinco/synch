import { expect, it } from "vitest";
import { LocalWork } from "./local-work";

it("serializes edits after failure and records a rename before recovering its old path", async () => {
  const events: string[] = [];
  const queue = new LocalWork({
    run: async (_kind, work) => work(async () => {}),
  }, async () => { events.push("recover"); });
  const failure = queue.run(async () => {
    events.push("edit");
    throw new Error("failed edit");
  });
  const rename = queue.run(async () => { events.push("rename"); }, "after");
  expect(queue.busy).toBe(true);
  await expect(failure).rejects.toThrow("failed edit");
  await rename;
  await queue.wait();
  expect(queue.busy).toBe(false);
  expect(events).toEqual(["recover", "edit", "rename", "recover"]);
});
