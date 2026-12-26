import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import type { ServerContext } from "./process";

export type LegacyServer = "versioned" | "unversioned";

// Comparison benchmarks overlay this harness on historical Node checkouts.
export function selfHostTarget(checkoutRoot: string) {
  const api = path.join(checkoutRoot, "apps/api");
  const bun = path.join(api, "src/deploy/targets/bun-community/main.ts");
  if (existsSync(bun)) return { runtime: "bun", command: "bun", entry: bun } as const;
  const node = path.join(api, "src/deploy/targets/node-community/main.ts");
  return {
    runtime: "node", command: path.join(api, "node_modules/.bin/tsx"),
    entry: existsSync(node) ? node : path.join(api, "src/self-host.ts"),
  } as const;
}

export async function startSelfHost(context: ServerContext, previousVersion?: LegacyServer) {
  const { checkoutRoot, directory, baseUrl, port, vars, launcher } = context;
  const { runtime: engine, command, entry } = selfHostTarget(checkoutRoot);
  const selfHost = (preload?: string) => launcher.serve(command, [
    ...(engine === "bun" ? ["--no-env-file"] : []), ...(preload ? ["--require", preload] : []), entry,
  ], {
    ...vars, PUBLIC_URL: baseUrl, PORT: String(port), HOST: "127.0.0.1", DATA_DIR: directory,
  });
  if (!previousVersion) {
    await selfHost();
    return;
  }

  const apiRoot = path.join(checkoutRoot, "apps/api");
  // Override the process-local JSON module before loading the API.
  // No changes to the checkout or production version selection.
  const preload = path.join(directory, "previous.mjs");
  const metadata = JSON.stringify(path.join(apiRoot, "metadata.json"));
  const change = previousVersion === "unversioned" ? "delete metadata.version" : "metadata.version = '2026.12.14'";
  await writeFile(preload, `import metadata from ${metadata};\n${change};\n`);
  await selfHost(preload);
  return async (previous: boolean) => {
    await launcher.stop();
    await selfHost(previous ? preload : undefined);
  };
}
