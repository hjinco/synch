import { serverUpgradeDeadline } from "@synch/sync-runtime";
import { createVault, signUpSession } from "@synch/sync-testkit/account";
import { startUpgradeServer } from "@synch/sync-testkit/server";
import { expect, it, onTestFinished } from "bun:test";
import { cli } from "../../harness/clients/cli";
import { offlinePeer } from "../../harness/clients/offline-peer";

const guide = "https://github.com/hjinco/synch/blob/main/docs/server-upgrade.md";

async function clients(grace: boolean) {
  const server = await startUpgradeServer("unversioned");
  onTestFinished(() => server.close());
  const session = await signUpSession(server.baseUrl);
  if (!session.bearer) throw new Error("Missing local test session");
  const remote = await createVault(server.baseUrl, session.cookie);
  const native = await cli(server.baseUrl, session.bearer, remote.id, grace);
  const peer = await offlinePeer(server.baseUrl, session.cookie, false, remote, grace);
  return { server, peer, native };
}

it("warns while syncing with an older server and remembers the upgrade across restarts", async () => {
  const { server, native, peer } = await clients(true);
  expect(serverUpgradeDeadline()).toBe("2027-01-15");
  await native.write("note.md", "base");
  await native.sync();
  expect(native.stderr.match(/Sync still works/g)).toHaveLength(1);
  for (const text of ["latest version", "2027-01-15", guide]) expect(native.stderr).toContain(text);
  expect(native.stderr).not.toMatch(/\bv[23]\b|2026\.12\.15|plugin|\bCLI\b/i);
  await peer.runtime.pullOnlyOnce();
  const hello = peer.network.received.map(text => JSON.parse(text)).find(frame => frame.type === "hello_ack");
  expect(hello).toBeDefined();
  expect(hello).not.toHaveProperty("apiVersion");
  await peer.disconnect();
  await peer.write("modify", "note.md", "edited offline");
  await server.upgrade();
  const upgraded = await peer.restart();
  await upgraded.sync();
  await native.pull();
  expect(await native.note()).toBe("edited offline");
  expect(native.stderr).not.toContain(guide);
  await server.downgrade();
  await native.pull("server_update_required");
  expect(native.stderr).toContain(guide);
  expect(native.stderr).not.toMatch(/\bv[23]\b|2026\.12\.15|plugin|\bCLI\b/i);
  const restarted = await peer.restart();
  await expect(restarted.runtime.pullOnlyOnce()).rejects.toMatchObject({ code: "server_update_required" });
});

it("pauses after grace and syncs pending edits once the server is upgraded", async () => {
  const { server, native, peer } = await clients(false);
  expect(serverUpgradeDeadline()).toBeUndefined();
  await native.pull("server_update_required");
  for (const text of ["latest version", guide]) expect(native.stderr).toContain(text);
  expect(native.stderr).not.toMatch(/Sync still works|\bv[23]\b|2026\.12\.15/i);
  const edit = "local text".repeat(20_000);
  await native.write("note.md", edit);
  await native.blockedSync("server_update_required");
  expect(await native.note()).toBe(edit);
  await peer.write("create", "pending.md", "keep me");
  expect((await peer.runtime.syncOnce(undefined)).complete).toBe(false);
  expect(peer.device.errors.splice(0)).toMatchObject([{ code: "server_update_required" }]);
  expect(await peer.store.listDirtyEntries()).toHaveLength(1);
  await server.upgrade();
  await peer.sync();
  await native.sync();
  await peer.runtime.pullOnlyOnce();
  expect(await peer.adapter.readBytes("note.md")).toEqual(new TextEncoder().encode(edit));
  expect(await native.text("pending.md")).toBe("keep me");
  expect(native.stderr).not.toContain(guide);
});
