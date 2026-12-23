import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

await Bun.build({
  entrypoints: ["dist/server.mjs"],
  target: "bun",
  format: "esm",
  bytecode: true,
  compile: {
    outfile: "dist/synch",
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
});

// libsql chooses its native addon via a dynamic require at runtime. Resolve
// the glibc package through the installed client so it matches the lockfile.
const client = createRequire(import.meta.url).resolve("@libsql/client");
const libsql = createRequire(client).resolve("libsql");
const addon = `@libsql/linux-${process.arch}-gnu`;
const binary = createRequire(libsql).resolve(addon);
await cp(path.dirname(binary), path.join("dist/node_modules", addon), { recursive: true });
