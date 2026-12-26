import { existsSync } from "node:fs";
import { cp, rename, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import ts from "typescript";
import { waitForCommand, type ServerContext } from "./process";

interface CloudflareOptions extends ServerContext {
  state: string;
  template?: string;
  snapshot?: string;
}

export async function startCloudflare(options: CloudflareOptions) {
  const { checkoutRoot, directory, baseUrl, port, vars, launcher, state, template, snapshot } = options;
  const apiRoot = path.join(checkoutRoot, "apps/api");
  const source = await readFile(path.join(apiRoot, "wrangler.jsonc"), "utf8");
  const parsed = ts.parseConfigFileTextToJson("wrangler.jsonc", source);
  if (parsed.error) throw new Error(ts.flattenDiagnosticMessageText(parsed.error.messageText, "\n"));
  // This config comes from the checked-out API project, not from a remote artifact.
  const config = parsed.config as {
    env?: unknown; secrets?: unknown;
    build?: { command?: string; cwd?: string };
    main: string; assets: { directory: string }; vars?: Record<string, unknown>;
    d1_databases: { database_id: string; migrations_dir: string; [key: string]: unknown }[];
  };
  // Production community Worker/DO/D1/R2. Managed policy has separate API integration coverage.
  delete config.env;
  delete config.secrets;
  // The copied config runs in temporary storage; resolve custom builds from the API checkout.
  if (config.build?.command) {
    config.build.cwd = path.resolve(apiRoot, config.build.cwd ?? ".");
  }
  config.main = path.join(apiRoot, config.main);
  config.assets.directory = path.join(apiRoot, config.assets.directory);
  // The sequential benchmark driver owns a separate template per checkout and invocation.
  const reuse = template !== undefined && existsSync(template);
  const cacheAssets = config.build?.command === "pnpm run build:public" && config.build.cwd === apiRoot;
  if (reuse && cacheAssets) {
    delete config.build;
    config.assets.directory = path.join(template, "assets");
  }
  config.vars = { ...config.vars, ...vars, BETTER_AUTH_URL: baseUrl };
  config.d1_databases = config.d1_databases.map(db => ({
    ...db, database_id: "00000000-0000-0000-0000-000000000001", migrations_dir: path.join(apiRoot, db.migrations_dir),
  }));
  const configPath = path.join(directory, "wrangler.json");
  await writeFile(configPath, JSON.stringify(config));

  const staging = path.join(directory, "template");
  const wrangler = path.join(apiRoot, "node_modules/.bin/wrangler");
  if (snapshot) {
    if (!reuse) throw new Error("Cloudflare snapshot requires its migration template");
  } else if (reuse) {
    await cp(path.join(template, "state"), state, { recursive: true });
  } else {
    const migration = launcher.launch(wrangler, ["d1", "migrations", "apply", "DB", "--local", "--config", configPath, "--persist-to", state]);
    try {
      const code = await waitForCommand(migration, 30_000);
      if (code !== 0) throw new Error(`Exit code: ${code}`);
    } catch (cause) {
      throw new Error(`D1 migration failed: ${launcher.logs()}`, { cause });
    }
    if (template) {
      // Copy only the state produced by the exited migration process, before dev starts.
      await cp(state, path.join(staging, "state"), { recursive: true });
    }
  }

  await launcher.serve(wrangler, [
    "dev", "--local", "--config", configPath, "--persist-to", state,
    "--ip", "127.0.0.1", "--port", String(port), "--inspector-port", "0",
  ]);
  if (template && !reuse) {
    if (cacheAssets) await cp(config.assets.directory, path.join(staging, "assets"), { recursive: true });
    await rename(staging, template);
  }
}
