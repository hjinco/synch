import "../../../../apps/obsidian-plugin/src/test-support/plugin-vault";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { signUp } from "@synch/sync-testkit/account";
import { startServer, type TestServer } from "@synch/sync-testkit/server";
import { snapshotSetup } from "../../../harness/snapshot";
import { encode, moveNote, type Replica } from "../../../harness/obsidian/context";

let server: TestServer;
let cookie: string;
beforeAll(async () => {
  server = await startServer("self-host");
  cookie = await signUp(server.baseUrl);
});
afterAll(async () => { await server?.close(); });
const account = () => ({ baseUrl: server.baseUrl, cookie });
async function sync(replica: Pick<Replica, "device" | "runtime">) {
  const result = await replica.runtime.syncOnce(undefined);
  expect(result.complete, String(replica.device.errors)).toBe(true);
  expect(replica.device.errors).toEqual([]);
}

describe.each(["desktop", "mobile"])("empty folders / receiving on %s", platform => {
  const receive = snapshotSetup(platform, account);
  for (const action of ["delete", "move", "hidden", "manual", "new-file"] as const) {
    it("parent after " + action, async () => {
      const source = await receive();
      const peer = await receive(undefined, { remote: source.remote });
      const parent = "Projects/Old";
      const file = parent + "/only.md";
      const bytes = encode("draft");
      const disk = peer.vault.plugin.app.vault.adapter;
      const attempts: string[] = [];
      const remove = disk.rmdir.bind(disk);
      disk.rmdir = async (path, recursive) => {
        attempts.push(path);
        if (recursive) throw new Error("Unsafe recursive deletion");
        await remove(path, recursive);
      };
      await source.vault.adapter.mkdir("Projects");
      await source.vault.adapter.mkdir(parent);
      if (action === "manual") {
        await disk.mkdir("Projects");
        await disk.mkdir(parent);
      }
      expect(await disk.exists(parent)).toBe(action === "manual");
      await source.vault.save(file, bytes);
      await sync(source);
      await peer.runtime.pullOnlyOnce();
      expect(await disk.stat(parent)).toMatchObject({ type: "folder" });
      expect(await peer.vault.adapter.readBytes(file)).toEqual(bytes);
      await peer.vault.refreshIndex([file]);
      if (action === "move") await moveNote(source, file, "moved.md", bytes);
      else await source.vault.remove(file);
      await sync(source);
      const sibling = action === "hidden" ? parent + "/.private" :
        action === "new-file" ? parent + "/fresh.md" : null;
      if (sibling) await peer.vault.save(sibling, encode("keep"));
      await peer.runtime.pullOnlyOnce();
      expect(await disk.exists(file)).toBe(false);
      if (action === "move") expect(await peer.vault.adapter.readBytes("moved.md")).toEqual(bytes);
      if (action === "delete" || action === "move") {
        expect(attempts).toEqual([parent, "Projects"]);
        expect(await disk.exists("Projects")).toBe(false);
        expect(await disk.exists(parent)).toBe(false);
        return;
      }
      expect(await disk.stat(parent)).toMatchObject({ type: "folder" });
      expect(await disk.list(parent)).toEqual({ files: sibling ? [sibling] : [], folders: [] });
      if (sibling) expect(await peer.vault.adapter.readBytes(sibling)).toEqual(encode("keep"));
      expect(attempts).toEqual([]);
    });
  }
});
