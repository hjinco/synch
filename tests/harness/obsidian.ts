import { signUp } from "@synch/sync-testkit/account";
import { startServer, startUpgradeServer, type TestServer } from "@synch/sync-testkit/server";
import { afterAll, beforeAll, describe } from "bun:test";
import { snapshotSetup } from "./snapshot";
import { concurrency } from "./obsidian/concurrency";
import { settingsSync } from "./obsidian/settingsSync";
import { deletions } from "./obsidian/deletions";
import { moves } from "./obsidian/moves";
import { legacyRecovery } from "./obsidian/legacyRecovery";
import { history } from "./obsidian/history";
import { snapshots } from "./obsidian/snapshots";

export function obsidianSnapshots(protocol: "v2" | "v3") {
  let server: TestServer;
  let cookie: string;
  beforeAll(async () => {
    server = protocol === "v2" ? await startUpgradeServer() : await startServer("self-host");
    cookie = await signUp(server.baseUrl);
  });
  afterAll(async () => { await server?.close(); });

  describe.each(["desktop", "mobile"])(`Obsidian ${protocol} on %s`, platform => {
    const mobile = platform === "mobile";
    const setup = snapshotSetup(platform, () => ({ baseUrl: server.baseUrl, cookie }));
    const context = { setup, protocol, mobile, baseUrl: () => server.baseUrl };
    if (protocol === "v3") {
      concurrency(context);
      settingsSync(context);
      deletions(context);
      moves(context);
      legacyRecovery(context);
      history(context);
    }
    snapshots(context);
  });
}
