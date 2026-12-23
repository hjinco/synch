// One line per request. The Rust scheduler chooses when the engine receives
// a message and when the caller sees its response, including lost replies.
import { createInterface } from "node:readline";
import { createTransferRoutes } from "../../src/server/modules/sync/v3/routes";
import { mapSyncCoordinatorApplicationError } from "../../src/server/modules/sync/http/error-mapper";
import { closeAllTestSqliteCoordinators } from "../helpers/sqlite-coordinator";
import { createVault, type LegacySnapshot } from "./vault";

async function connect(snapshot?: LegacySnapshot) {
  const { engine, session, runtime } = await createVault(snapshot);
  const routes = createTransferRoutes(engine);
  routes.onError((error) => {
    const response = mapSyncCoordinatorApplicationError(error);
    if (!response) throw error;
    return response;
  });
  type Input<K extends "commitV3" | "listStates" | "listVersions"> = Parameters<
    (typeof engine.entries)[K]
  >[1];
  type Request = { peer: string; now: number } & (
    | { op: "list"; data: Input<"listStates"> }
    | { op: "versions"; data: Input<"listVersions"> }
    | { op: "commit"; data: Input<"commitV3"> }
    | {
        op: "http";
        path: string;
        method: string;
        headers: Record<string, string>;
        body: string | null;
        json: string | null;
      }
  );
  async function request(msg: Request) {
    runtime.advanceTo(msg.now);
    const author = session(msg.peer);
    switch (msg.op) {
      case "list":
        return engine.entries.listStates(author, msg.data);
      case "versions":
        return engine.entries.listVersions(author, msg.data);
      case "commit":
        return engine.entries.commitV3(author, msg.data);
      case "http": {
        const headers = new Headers(msg.headers);
        headers.set("authorization", "Bearer " + msg.peer);
        const body = msg.body === null ? msg.json : Buffer.from(msg.body, "base64");
        if (msg.json !== null) headers.set("content-type", "application/json");
        if (body !== null) headers.set("content-length", String(Buffer.byteLength(body)));
        const response = await routes.request(msg.path, { method: msg.method, headers, body });
        const status = response.status;
        if (status === 204) return { status };
        if (response.headers.get("content-type")?.includes("application/json")) {
          return { status, json: await response.json() };
        }
        return { status, body: Buffer.from(await response.arrayBuffer()).toString("base64") };
      }
      default:
        throw new Error("unknown simulation operation");
    }
  }
  return { request, dispose: () => engine.dispose() };
}

let vault: Awaited<ReturnType<typeof connect>> | undefined;
function close() {
  vault?.dispose();
  vault = undefined;
  closeAllTestSqliteCoordinators();
}
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const message = JSON.parse(line);
    if (message.op === "reset") {
      close();
      vault = await connect(message.snapshot);
      console.log("true");
    } else {
      if (!vault) throw new Error("no simulation vault");
      console.log(JSON.stringify(await vault.request(message)));
    }
  }
} finally {
  close();
}
