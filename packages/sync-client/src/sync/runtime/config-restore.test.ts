import { expect, it, vi } from "vitest";
import { ConfigRestore } from "./config-restore";

it("keeps a newer scan of the same entry while finishing a restore", async () => {
  const apply = vi.fn(async () => 1);
  const restore = new ConfigRestore(path => path === "app.json", apply);
  restore.replace(new Map([["a", "app.json"], ["b", "ignored"]]));
  const first = restore.afterPull();
  restore.replace(new Map([["a", "app.json"]]));
  await first;
  expect(apply).toHaveBeenCalledWith(["a"]);
  expect(restore.hasPending()).toBe(true);
  await restore.afterPull();
  expect(restore.hasPending()).toBe(false);
});

it("retains failed restores and checks the current rules before retrying", async () => {
  let enabled = true;
  const apply = vi.fn(async () => 1).mockRejectedValueOnce(new Error("offline"));
  const restore = new ConfigRestore(() => enabled, apply);
  restore.replace(new Map([["a", "app.json"]]));
  await expect(restore.afterPull()).rejects.toThrow("offline");
  expect(restore.hasPending()).toBe(true);
  enabled = false;
  await restore.afterPull();
  expect(apply).toHaveBeenCalledTimes(1);
});
