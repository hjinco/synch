import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { parse } from "jsonc-parser";
import { expect, it } from "vitest";

function readConfig(path: string) {
  const url = new URL(path, import.meta.url);
  const config = parse(readFileSync(url, "utf8"), [], { allowTrailingComma: true });
  return { url, config };
}

it("keeps the deployed Worker names and shared settings while isolating managed bindings", () => {
  const community = readConfig("../../wrangler.jsonc").config;
  const managed = readConfig("../../wrangler.managed.jsonc").config;
  expect(community.name).toBe("synch-api");
  expect(managed.name).toBe("synch-api-managed");
  expect(community.main).toBe("src/deploy/targets/cloudflare-community/worker.ts");
  expect(managed.main).toBe("src/deploy/targets/cloudflare-managed/worker.ts");
  expect(community.env).toBeUndefined();
  expect(community.queues).toBeUndefined();
  expect(community.send_email).toBeUndefined();
  expect(community.d1_databases[0].database_id).toBeUndefined();
  expect(managed.d1_databases[0].database_id).toBeTruthy();
  for (const key of [
    "compatibility_date",
    "compatibility_flags",
    "build",
    "assets",
    "upload_source_maps",
    "rules",
    "migrations",
    "durable_objects",
  ]) {
    expect(community[key], key).toBeDefined();
    expect(managed[key], key).toEqual(community[key]);
  }
});

it("runs the managed Worker with local resources and no deployment secrets", () => {
  const deployment = readConfig("../../wrangler.managed.jsonc");
  const managed = deployment.config;
  const { url, config } = readConfig("../wrangler.jsonc");

  expect(config.secrets).toBeUndefined();
  expect(new URL(config.main, url).href).toBe(new URL(managed.main, deployment.url).href);
  for (const key of ["compatibility_date", "compatibility_flags", "rules", "migrations"]) {
    expect(config[key], key).toEqual(deployment.config[key]);
  }
  expect(config.durable_objects).toEqual(managed.durable_objects);
  expect(config.send_email).toEqual(managed.send_email);
  expect(config.vars.SYNC_TOKEN_TTL_SECONDS).toBe(managed.vars.SYNC_TOKEN_TTL_SECONDS);

  const bindings = (resources: { binding: string }[]) =>
    resources.map(({ binding }) => binding).sort();
  expect(bindings(config.d1_databases)).toEqual(bindings(managed.d1_databases));
  expect(bindings(config.r2_buckets)).toEqual(bindings(managed.r2_buckets));
  expect(bindings(config.queues.producers)).toEqual(bindings(managed.queues.producers));
});
