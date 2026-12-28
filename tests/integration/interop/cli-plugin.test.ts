import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "bun:test";
import { Platform } from "obsidian";
import { recordPass } from "../../contracts/typescript/coverage";
import { executeActions, expectScenario, fixtureFiles, sharedScenarios } from "../../contracts/typescript/runner";
import { expectReplicas } from "../../harness/observations";
import { observePlugin, pluginDevice } from "../../harness/clients/plugin-device";
import { cli } from "../../harness/clients/cli";
import { catchUp, nativeDevice, observeNative, quiet } from "../../harness/clients/native-device";
import { setupPluginVault, verifyPluginRecovery } from "../../harness/clients/plugin-scenario";

describe("native + plugin", () => {
  it.each(["Desktop", "Mobile"])("replays a lost %s upload reply and the newer edit after a plugin restart", async platform => {
    const original = { ...Platform };
    const mobile = platform === "Mobile";
    Object.assign(Platform, { isMobile: mobile, isDesktop: !mobile, isMobileApp: mobile, isDesktopApp: !mobile });
    vi.stubGlobal("window", globalThis);
    onTestFinished(() => {
      vi.unstubAllGlobals();
      Object.assign(Platform, original);
    });
    const { plugin, baseUrl, bearer, remote } = await setupPluginVault([]);
    const path = "private-recovery.md";
    const first = "private first edit";
    const later = "private edit before restart";
    expect(plugin.diagnostics.recording).toBe(false);
    expect(plugin.diagnostics.setRecording(true)).toBe(true);

    const { lost } = await plugin.network.controls.loseCommitReply(async () => {
      await plugin.vault.save(path, Buffer.from(first));
      // The harness drops the reply before the engine observes the disconnect.
      await vi.waitFor(() => {
        expect(plugin.network.controls.awaitingCommitReply).toBe(false);
        expect(plugin.inFlight()).toBe(false);
      }, { timeout: 10_000, interval: 10 });
    });
    expect(lost).toBe(1);
    await plugin.stop();
    // No watcher or manual sync can supply the newer edit during shutdown.
    await plugin.vault.storage.writeBinary(path, new TextEncoder().encode(later).buffer);
    const next = await plugin.restart();
    expect(next.diagnostics.recording).toBe(true);
    await next.connect();
    await next.waitForSync(2);
    const local = await observePlugin(next);
    await next.stop();

    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", 2);
    const expected = fixtureFiles([{ path, content: later }]);
    expectReplicas([local, await observeNative(native)], expected, 2);

    const archive = await next.diagnostics.prepareExport();
    expect(archive).toMatchObject({ gaps: 0, memoryOnly: false });
    const bytes = Buffer.from(archive.bytes);
    for (const secret of [path, first, later, bearer, remote.id, baseUrl]) expect(bytes.includes(secret)).toBe(false);
    const file = join(native.vault, "..", "restart.synctrace");
    await writeFile(file, bytes, { flag: "wx" });
    const output = await native.command(["--api-url", "offline", "trace", "replay", file, "--json"]);
    const report = JSON.parse(output);
    expect(report).toMatchObject({ openSessions: [], unsafeOutcome: false, incomplete: false });
    const segments = report.segments.filter((s: { uploadEvents: { dispatched: number } }) => s.uploadEvents.dispatched);
    expect(segments).toMatchObject([
      { platform, scheduler: "matched", upload: { status: "matched" }, uploadEvents: { dispatched: 1, noReply: 1 } },
      { platform, scheduler: "matched", upload: { status: "matched" }, crossSessionIdentity: "unproven",
        uploadEvents: { exactEchoes: 1, laterEditQueued: 1, dispatched: 1, accepted: 1 } },
    ]);
    expect(segments[0].session).not.toBe(segments[1].session);
  });

  it("converges on one conflict name when CLI and plugin publish independent creates", async () => {
    const { plugin, baseUrl, bearer, remote } = await setupPluginVault([]);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    const offline = nativeDevice(native, [], 0);
    await offline.write("note.md", Buffer.from("cli"));
    await offline.reopen();
    expect((await native.inspect()).entries).toEqual([]);
    let pluginId = "";
    await native.during("upload", async () => {
      await plugin.vault.save("note.md", Buffer.from("plugin"));
      await plugin.waitForSync(1);
      pluginId = (await observePlugin(plugin)).entries[0].id;
    });
    await plugin.waitForSync(3);
    const nativeId = (await native.inspect()).entries.find(e => e.id !== pluginId)!.id;
    const cliFirst = nativeId < pluginId;
    const copy = `note (conflict ${cliFirst ? pluginId : nativeId}).md`;
    const files = fixtureFiles([
      { path: "note.md", content: cliFirst ? "cli" : "plugin" },
      { path: copy, content: cliFirst ? "plugin" : "cli" },
    ]);
    const ids = expectReplicas([await observeNative(native), await observePlugin(plugin)], files, 3);
    expect(ids.get("note.md")).toBe(cliFirst ? nativeId : pluginId);
    expect(ids.get(copy)).toBe(cliFirst ? pluginId : nativeId);
    await quiet(native, "sync", 3);
  });

  it("keeps an offline CLI draft when a plugin moves a note to its path", async () => {
    const initial = [{ path: "old.md", content: "original" }];
    const { plugin, before, originals, baseUrl, bearer, remote } = await setupPluginVault(initial);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const offline = nativeDevice(native, initial, before);
    await offline.write("note.md", Buffer.from("draft"));
    await offline.reopen();
    await plugin.vault.rename("old.md", "note.md");
    await plugin.waitForSync(before + 1);

    await native.sync();
    const observed = await observeNative(native);
    const copy = [...observed.files.keys()].find(path => path.startsWith("note (conflict "));
    if (!copy) throw new Error("Missing displaced draft");
    await plugin.waitForSync(before + 2);
    const files = fixtureFiles([{ path: "note.md", content: "original" }, { path: copy, content: "draft" }]);
    const ids = expectReplicas([observed, await observePlugin(plugin)], files, before + 2);
    expect(ids.get("note.md")).toBe(originals.get("old.md"));
    expect(ids.get(copy)).not.toBe(originals.get("old.md"));
    await quiet(native, "sync", before + 2);
  });

  it("keeps both histories across an offline CLI swap and a later plugin save", async () => {
    const initial = [{ path: "a.md", content: "left" }, { path: "b.md", content: "right" }];
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setupPluginVault(initial);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const reader = await freshPeer("offline");
    await reader.connect();
    await reader.waitForSync(before);
    reader.disconnect();
    await reader.expectOffline();

    const offline = nativeDevice(native, initial, before);
    await offline.rename("a.md", "temp.md");
    await offline.rename("b.md", "a.md");
    await offline.rename("temp.md", "b.md");
    await offline.reopen();
    await native.sync();
    await plugin.waitForSync(before + 2);
    await plugin.vault.save("a.md", Buffer.from("edited right"));
    const cursor = before + 3;
    await plugin.waitForSync(cursor);
    await reader.reconnect();
    await reader.waitForSync(cursor);
    await quiet(native, "pull", cursor);
    const files = fixtureFiles([{ path: "a.md", content: "edited right" }, { path: "b.md", content: "left" }]);
    const ids = expectReplicas([await observeNative(native), await observePlugin(plugin), await observePlugin(reader)], files, cursor);
    expect(ids.get("a.md")).toBe(originals.get("b.md"));
    expect(ids.get("b.md")).toBe(originals.get("a.md"));
    await quiet(native, "sync", cursor);
  });

  it("preserves file identities when offline clients miss a three-file rename cycle", async () => {
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setupPluginVault([
      { path: "a.md", content: "left" }, { path: "b.md", content: "right" }, { path: "c.md", content: "third" },
    ]);
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    await quiet(native, "pull", before);
    const reader = await freshPeer("offline");
    await reader.connect();
    await reader.waitForSync(before);
    reader.disconnect();
    await reader.expectOffline();

    let cursor = before;
    for (const [from, to] of [["a.md", "temp.md"], ["b.md", "a.md"], ["c.md", "b.md"], ["temp.md", "c.md"]]) {
      await plugin.vault.rename(from, to);
      await plugin.waitForSync(++cursor);
    }
    await quiet(native, "pull", cursor);
    await reader.reconnect();
    await reader.waitForSync(cursor);
    const files = fixtureFiles([
      { path: "a.md", content: "right" }, { path: "b.md", content: "third" }, { path: "c.md", content: "left" },
    ]);
    const ids = expectReplicas([await observeNative(native), await observePlugin(reader)], files, cursor);
    expect(ids.get("a.md")).toBe(originals.get("b.md"));
    expect(ids.get("b.md")).toBe(originals.get("c.md"));
    expect(ids.get("c.md")).toBe(originals.get("a.md"));
  });

  const name = "independent-offline-restarts";
  it(`shared sync / ${name}`, async () => {
    const scenario = sharedScenarios.find(test => test.name === name);
    if (!scenario) throw new Error(`Missing shared scenario ${name}`);
    const { plugin, before, originals, freshPeer, baseUrl, bearer, remote } = await setupPluginVault(scenario.initial);
    expect(scenario.devices).toEqual(["a", "b"]);
    expect(scenario.sync).toBe("together");
    const native = await cli(baseUrl, bearer, remote.id, false, { shared: true });
    expect(await native.pull()).toBe(before);
    expect(expectReplicas([await observeNative(native)], fixtureFiles(scenario.initial), before)).toEqual(originals);
    plugin.disconnect();
    const obsidian = await pluginDevice(plugin);
    await executeActions(scenario, new Map([
      ["a", nativeDevice(native, scenario.initial, before)],
      ["b", obsidian],
    ]));
    expect(obsidian.current).not.toBe(plugin);
    const [synced] = await Promise.all([native.sync(), obsidian.reconnect()]);
    expect(synced.metrics.stageTimings.http.calls).toBeGreaterThan(0);
    const cursor = before + scenario.changes;
    await catchUp(native, { known: before, target: cursor });
    await obsidian.current.waitForSync(cursor);
    const replicas = [await observeNative(native), await observePlugin(obsidian.current)];
    const outcome = expectScenario(scenario, replicas, originals, cursor);
    await verifyPluginRecovery([obsidian.current], freshPeer, outcome);
    const { ids, expected } = outcome;
    expect((await quiet(native, "sync", cursor)).ids).toEqual(Object.fromEntries(ids));
    expect(expectReplicas([await observeNative(native)], expected, cursor)).toEqual(ids);
    recordPass("native-plugin", name);
  });
});
