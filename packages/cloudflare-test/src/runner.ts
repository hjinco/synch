import { plugin } from "bun";
import { afterAll } from "bun:test";
import { readD1Migrations } from "@cloudflare/workers-utils";
import { Miniflare, convertV4MiniflareOptions, type V4WorkerOptionsShape } from "miniflare";
import { unstable_getMiniflareWorkerOptions } from "wrangler";
import { bundle } from "./bundle";

type Options = {
  configPath: string;
  migrationsDir: string;
  filter: RegExp;
  bindings: V4WorkerOptionsShape["bindings"];
  serviceBindings?: V4WorkerOptionsShape["serviceBindings"];
};

// The preload installs this loader only for the configured integration files.
// Each file registers its own cases with Bun, including when run with -t.
let worker: Awaited<ReturnType<typeof configure>>;
export async function cloudflareTests(config: Options) {
  worker = await configure(config);
  // A preload hook also runs when -t skips the last file's own hooks.
  afterAll(dispose);
  plugin({
    name: "@synch/cloudflare-test",
    setup(builder) {
      builder.onLoad({ filter: config.filter }, () => ({
        loader: "js",
        contents: `
          import * as bun from "bun:test";
          import { register } from "@synch/cloudflare-test";
          await register(import.meta.path, bun);
        `,
      }));
    },
  });
}

async function configure(options: Options) {
  const { workerOptions: config, main } = unstable_getMiniflareWorkerOptions(options.configPath);
  if (!main) throw new Error("Expected a Wrangler main entry point");
  const workerOptions: V4WorkerOptionsShape = config;
  const classes = new Set<string>();
  for (const binding of Object.values(workerOptions.durableObjects ?? {})) {
    if (typeof binding === "string") classes.add(binding);
    else if (!binding.scriptName) classes.add(binding.className);
  }

  const migrations = await readD1Migrations({ migrationsDir: options.migrationsDir });
  return {
    main,
    classes: [...classes],
    options: {
      ...workerOptions,
      // Bun.build inlines text modules, including SQL migrations.
      modulesRules: undefined,
      compatibilityFlags: [...workerOptions.compatibilityFlags ?? [], "unsafe_module", "no_handle_cross_request_promise_resolution"],
      unsafeDirectSockets: [{ entrypoint: "Runner", host: "127.0.0.1", port: 0 }],
      bindings: { ...workerOptions.bindings, ...options.bindings, TEST_MIGRATIONS: migrations },
      serviceBindings: { ...workerOptions.serviceBindings, ...options.serviceBindings },
    },
  };
}

let active: Miniflare | undefined;
async function dispose() {
  const mf = active;
  active = undefined;
  await mf?.dispose();
}

async function start(script: string) {
  // One Bun worker can run multiple files before the preload hook fires.
  await dispose();
  active = new Miniflare(convertV4MiniflareOptions({
    ...worker.options,
    modules: true,
    scriptPath: "worker.mjs",
    script,
    cf: false,
  }));
  // The direct socket leaves the application's default handlers intact.
  return active.unsafeGetDirectURL(undefined, "Runner");
}

export async function register(file: string, bun: typeof import("bun:test")) {
  const { script, remap } = await bundle(file, worker.main, worker.classes);
  try {
    let url = await start(script);
    async function dispatch(init?: RequestInit) {
      const response = await fetch(url, init);
      if (!response.ok) throw new Error(await remap(await response.text()));
      return response;
    }
    const list = await dispatch();
    const cases = await list.json() as { name: string; timeout?: number }[];
    if (!cases.length) throw new Error(`No tests in ${file}`);

    async function migrate() {
      await dispatch({ method: "PUT" });
    }
    // File hooks run only when at least one test matches Bun's filter.
    bun.beforeAll(migrate);
    let previous: AbortSignal | undefined;
    bun.beforeEach(async () => {
      // A timeout aborts Bun's fetch while workerd can still be running
      // the callback. Start clean before another case touches its state.
      if (previous?.aborted) {
        url = await start(script);
        await migrate();
      }
    });
    const test = bun.test.extend({});
    cases.forEach(({ name, timeout }, index) => {
      test.serial(name, async ({ signal }) => {
        previous = signal;
        await dispatch({ method: "POST", body: JSON.stringify(index), signal });
      }, timeout);
    });
  } catch (error) {
    await dispose();
    throw error;
  }
}
