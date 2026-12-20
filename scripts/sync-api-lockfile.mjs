import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { syncApiLockfile } from "./api-lockfile/sync.mjs";

const { values } = parseArgs({ options: { check: { type: "boolean" } } });
await syncApiLockfile(fileURLToPath(new URL("../", import.meta.url)), values.check);
console.log(
  values.check ? "apps/api/pnpm-lock.yaml is up to date." : "Updated apps/api/pnpm-lock.yaml.",
);
