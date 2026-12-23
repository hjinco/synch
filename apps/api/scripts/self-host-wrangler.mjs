import { posix } from "node:path";
import { isDeepStrictEqual as equal } from "node:util";
import { isObject } from "./self-host-jsonc.mjs";

// Deploy to Cloudflare provisions the top-level Community environment. Never
// inherit a different deployment's identity, even if the old names were defaults.
const deploymentKeys = new Set(["name", "account_id", "route", "routes", "workers_dev"]);
const resources = new Map([
  [
    "d1_databases",
    { required: "DB", identity: ["database_id", "database_name", "preview_database_id"] },
  ],
  [
    "r2_buckets",
    { required: "SYNC_BLOBS", identity: ["bucket_name", "preview_bucket_name", "jurisdiction"] },
  ],
]);

function byBinding(list = [], key) {
  if (!Array.isArray(list)) throw new Error(`Expected an array at ${key}`);
  const bindings = new Map();
  for (const item of list) {
    const name = item?.binding;
    if (typeof name !== "string" || !name.trim() || bindings.has(name)) {
      throw new Error(`Missing or duplicate binding in ${key}`);
    }
    bindings.set(name, item);
  }
  return bindings;
}

function field(object, key) {
  return object && Object.hasOwn(object, key) ? object[key] : undefined;
}

// Wrangler uses one binding namespace per Worker. Check the combined result
// before mirroring, even when each input is valid on its own.
function checkBindings(config, env, prefix) {
  const owners = new Map();
  function add(name, source) {
    if (typeof name !== "string") return;
    if (owners.has(name)) {
      throw new Error(
        `Binding ${name} is used by both ${owners.get(name)} and ${source}. Rename one before updating.`,
      );
    }
    owners.set(name, source);
  }

  // Read names only from binding declarations. Variable values may themselves
  // contain arbitrary JSON, including fields named "binding".
  for (const name of Object.keys(env.vars ?? {})) add(name, `${prefix}vars`);
  for (const name of env.secrets?.required ?? []) add(name, `${prefix}secrets.required`);
  for (const [key, entries] of Object.entries(env)) {
    if (!Array.isArray(entries)) continue;
    const property = key === "send_email" || key === "ratelimits" ? "name" : "binding";
    for (const entry of entries) add(entry?.[property], prefix + key);
  }
  for (const entry of env.queues?.producers ?? []) add(entry.binding, `${prefix}queues.producers`);
  for (const key of ["durable_objects", "unsafe"]) {
    for (const entry of env[key]?.bindings ?? []) add(entry.name, `${prefix}${key}.bindings`);
  }
  for (const key of [
    "ai",
    "browser",
    "images",
    "media",
    "stream",
    "version_metadata",
    "websearch",
  ]) {
    add(env[key]?.binding, prefix + key);
  }

  // Named environments inherit assets and log forwarding unless overridden.
  // Legacy module maps are always top-level.
  const assets = env.assets ?? config.assets;
  add(assets?.binding, env.assets ? `${prefix}assets` : "assets");
  const logfwdr = env.logfwdr ?? config.logfwdr;
  for (const entry of logfwdr?.bindings ?? []) {
    add(entry.name, env.logfwdr ? `${prefix}logfwdr.bindings` : "logfwdr.bindings");
  }
  for (const key of ["wasm_modules", "text_blobs", "data_blobs"]) {
    for (const name of Object.keys(config[key] ?? {})) add(name, key);
  }
}

function mergeResources(key, template, local, upstream, merge) {
  const { required, identity } = resources.get(key);
  const previous = byBinding(field(template, key), key);
  const current = byBinding(local, key);
  const next = byBinding(upstream, key);
  const added = [...next.keys()].filter((name) => !previous.has(name));
  // A removal alongside an addition may be a rename, even if the deployment
  // already dropped the old binding. Confirm the mapping in the saved template.
  for (const name of new Set([...previous.keys(), required])) {
    if (current.has(name) !== next.has(name)) {
      throw new Error(`Review the missing or renamed ${key} binding ${name} before updating.`);
    }
    if (previous.has(name) && !next.has(name) && added.length) {
      throw new Error(
        `Upstream removed ${key} binding ${name} and added ${added.join(", ")}. Confirm the mapping in upstreamWrangler.`,
      );
    }
  }
  // On the first merge the provisioned bindings already exist locally. Once
  // we have a template, a new name may belong to an unrelated local resource.
  const collision = added.find((name) => current.has(name));
  if (template !== undefined && collision) {
    throw new Error(
      `New ${key} binding ${collision} already exists locally. Rename the local binding or confirm reuse in upstreamWrangler.`,
    );
  }
  const result = [];
  for (const name of new Set([...current.keys(), ...next.keys()])) {
    const existing = current.get(name);
    const incoming = next.get(name);
    if (!existing || !incoming) {
      result.push(existing ?? incoming);
      continue;
    }
    const target = { ...incoming };
    for (const property of identity) {
      if (Object.hasOwn(existing, property)) target[property] = existing[property];
      else delete target[property];
    }
    result.push(merge(previous.get(name), existing, target, [key, name]));
  }
  return result.length || upstream !== undefined || local !== undefined ? result : undefined;
}

// The old hash tracked the latest *seen* template, even when the clone never
// applied it. Only migrate known historical defaults during this first merge.
function bootstrap(path, local, upstream, warn) {
  if (local === undefined) return upstream;
  if (path === "build.watch_dir" && local === "./web") return upstream;
  if (path === "vars.SELF_HOSTED" && local === true) return upstream;
  if (upstream === undefined) return local;
  if (
    path === "migrations" ||
    path === "durable_objects" ||
    path.startsWith("durable_objects.") ||
    path === "triggers" ||
    path === "triggers.crons"
  ) {
    throw new Error(
      `No previous template to resolve conflicting ${path}. Review it before updating.`,
    );
  }
  warn(`Kept your \`${path}\` setting on the first merge. Check it against the upstream template.`);
  return local;
}

export function mergeWrangler(base, local, upstream, warn) {
  if (upstream.name && (typeof local.name !== "string" || !local.name.trim())) {
    throw new Error("Restore the deployed Worker name in wrangler.jsonc.");
  }

  // The mirror deletes the forwarding entrypoint. Migrate references even
  // in clones with a saved template or a custom named environment.
  const deployment = structuredClone(local);
  function migrateEntrypoint(env, target) {
    if (target && typeof env.main === "string" && posix.normalize(env.main) === "src/index.ts") {
      env.main = target;
    }
  }
  migrateEntrypoint(deployment, upstream.main);
  for (const [name, env] of Object.entries(deployment.env ?? {})) {
    migrateEntrypoint(env, upstream.env?.[name]?.main ?? upstream.main);
  }

  function merge(previous, current, next, path) {
    const key = path.join(".");
    if (path.length === 1 && deploymentKeys.has(key)) return current;
    if (path.length === 1 && resources.has(key)) {
      return mergeResources(key, base, current, next, merge);
    }
    // Managed moved to its own file. Retire only a known, unchanged
    // template. Older updaters sometimes kept local queues while saving
    // a newer template, so differences cannot safely be discarded.
    if (
      path.length === 1 &&
      key === "env" &&
      previous?.managed &&
      next === undefined &&
      isObject(current)
    ) {
      // Merge by environment even when upstream removed the entire map.
      const remaining = merge(previous, current, {}, path);
      return Object.keys(remaining).length ? remaining : undefined;
    }
    if (
      path.length === 2 &&
      key === "env.managed" &&
      previous &&
      current &&
      next === undefined &&
      !equal(current, previous)
    ) {
      warn(
        "Kept your local `env.managed` settings. Synch now uses a separate wrangler.managed.jsonc.",
      );
      return current;
    }
    // An existing deployment may intentionally omit required secrets, even
    // the entire list. A newly added environment is copied as a whole below.
    const environmentField = path.length === 1 || (path.length === 3 && path[0] === "env");
    if (
      base === undefined &&
      environmentField &&
      path.at(-1) === "secrets" &&
      next?.required !== undefined &&
      !equal(current?.required, next.required)
    ) {
      warn(
        `Kept your \`${key}.required\` setting. Review the upstream list and add any secrets your deployment needs.`,
      );
      return current;
    }
    // Descend even when an entire object matches the baseline. Its children
    // may include deployment-owned fields. Missing properties mean deletion.
    if (isObject(current) && isObject(next) && (previous === undefined || isObject(previous))) {
      const entries = [];
      for (const child of new Set([...Object.keys(current), ...Object.keys(next)])) {
        const value = merge(field(previous, child), field(current, child), field(next, child), [
          ...path,
          child,
        ]);
        if (value !== undefined) entries.push([child, value]);
      }
      return Object.fromEntries(entries);
    }
    if (equal(current, next)) return current;
    if (base === undefined) return bootstrap(key, current, next, warn);
    if (equal(current, previous)) return next;
    if (equal(next, previous)) return current;
    throw new Error(`Both your deployment and upstream changed ${key} differently.`);
  }

  const merged = merge(base, deployment, upstream, []);
  if (upstream.build?.command && merged.build?.command !== upstream.build.command) {
    warn(
      "Your custom build must generate the web assets and server entry. Include `pnpm run build:public` before deployment.",
    );
  }
  checkBindings(merged, merged, "");
  for (const [name, env] of Object.entries(merged.env ?? {})) {
    checkBindings(merged, env, `env.${name}.`);
  }
  return merged;
}
