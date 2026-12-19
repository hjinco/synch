import Dexie from "dexie/dist/dexie.mjs";

type Protocol = "v2" | "v3";

function deploymentKey(base: string): string {
  const url = new URL(base);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("Invalid deployment URL");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

// Independent of vault databases and credentials. A delayed v2 hello from
// another window must observe any committed v3 cutover in this transaction.
export async function confirmDeployment(base: string, observed: Protocol): Promise<Protocol> {
  const server = deploymentKey(base);
  const db = new Dexie("synch:deployments:v1", { chromeTransactionDurability: "strict" });
  db.version(1).stores({ deployments: "&server" });
  const deployments = db.table<{ server: string; protocol: Protocol }, string>("deployments");
  try {
    return await db.transaction("rw", deployments, async () => {
      const saved = await deployments.get(server);
      if (saved?.protocol === "v3") return "v3";
      if (saved !== undefined && saved.protocol !== "v2") throw new Error("Invalid sync deployment record");
      if (!saved || observed === "v3") await deployments.put({ server, protocol: observed });
      return observed;
    });
  } finally {
    db.close();
  }
}
