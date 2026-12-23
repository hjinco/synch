import Dexie from "dexie/dist/dexie.mjs";

export type Protocol = "v2" | "v3";

function deploymentKey(base: string): string {
  const url = new URL(base);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error("Invalid deployment URL");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

// Reads never seed a version. Keep an absent record distinct from a corrupt one.
export async function readDeployment(base: string): Promise<Protocol | "unknown"> {
  return deploymentRecord(base);
}

export async function confirmDeployment(base: string, observed: Protocol): Promise<Protocol> {
  return deploymentRecord(base, observed);
}

function deploymentRecord(base: string): Promise<Protocol | "unknown">;
function deploymentRecord(base: string, observed: Protocol): Promise<Protocol>;
async function deploymentRecord(base: string, observed?: Protocol): Promise<Protocol | "unknown"> {
  const server = deploymentKey(base);
  const db = new Dexie("synch:deployments:v1", { chromeTransactionDurability: "strict" });
  db.version(1).stores({ deployments: "&server" });
  const deployments = db.table<{ server: string; protocol: Protocol }, string>("deployments");
  try {
    return await db.transaction(observed ? "rw" : "r", deployments, async () => {
      const saved = await deployments.get(server);
      if (saved?.protocol === "v3") return "v3";
      if (saved !== undefined && saved.protocol !== "v2")
        throw new Error("Invalid sync deployment record");
      if (!observed) return saved?.protocol ?? "unknown";
      // Re-read inside the write transaction to fence late v2 confirmations.
      if (!saved || observed === "v3") await deployments.put({ server, protocol: observed });
      return observed;
    });
  } finally {
    db.close();
  }
}
