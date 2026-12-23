import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function affectedTasks(base, head) {
  // A first push, a rewritten branch or an unavailable comparison must run everything.
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", base, head], { stdio: "ignore" });
  } catch {
    console.error("No reliable Git base. Running every CI suite.");
    return null;
  }

  const config = JSON.parse(readFileSync("turbo.json", "utf8"));
  const targets = Object.keys(config.tasks).filter(
    (name) =>
      name.startsWith("//#ci:") ||
      name.startsWith("@synch/sync-tests#") ||
      name.startsWith("@synch/api#test:"),
  );
  const turbo = fileURLToPath(import.meta.resolve("turbo"));
  const result = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--no-env-file",
        turbo,
        "query",
        "affected",
        "--base",
        base,
        "--head",
        head,
        "--tasks",
        ...targets,
        "//#lint",
        "typecheck",
      ],
      { encoding: "utf8", stdio: "pipe" },
    ),
  );
  if (result.errors?.length) throw new Error(JSON.stringify(result.errors));
  return result.data.affectedTasks.items;
}

export function ciPlan(base = "origin/main", head = "HEAD") {
  const tasks = affectedTasks(base, head);
  const names = new Set(tasks?.map((task) => task.fullName));
  const all = !tasks || names.has("//#ci:plan");
  const selected = (suite) => all || names.has("//#ci:" + suite);
  const vault = selected("vault");
  const build = vault || selected("api");
  const apiTests = ["test:web", "test:unit", "test:e2e:bun", "test:integration:cloudflare"].filter(
    (test) => build || names.has("@synch/api#" + test),
  );
  const api = apiTests.length > 0 || names.has("@synch/api#typecheck");

  const adaptiveTests = [
    "integration:obsidian",
    "integration:interop",
    "integration:transfer",
    "integration:cli",
  ];
  const tests = ["integration:wasm", "e2e:cli", ...adaptiveTests].filter(
    (test) => all || names.has("@synch/sync-tests#" + test),
  );
  const wasm = tests.includes("integration:wasm") || tests.includes("e2e:cli");
  const adaptive = adaptiveTests.some((test) => tests.includes(test));
  const docker = build || names.has("@synch/sync-tests#integration:upgrade");

  // Wasm and shared tooling changes cover every client. Otherwise let Turbo
  // select TypeScript consumers, including harness imports outside pnpm.
  const packages = new Set();
  if (!selected("clients")) {
    for (const task of tasks) {
      const name = task.package.name;
      if (task.name === "typecheck" && name.startsWith("@synch/") && name !== "@synch/api") {
        packages.add(name);
      }
    }
    if (tests.length || docker) packages.add("@synch/sync-tests");
  }
  const plugin = selected("clients") || [...packages].some((name) => name !== "@synch/sync-tests");
  const rust = selected("rust");

  return {
    lint: all || names.has("//#lint"),
    automation: rust || selected("automation"),
    vault,
    api,
    build,
    apiTests,
    docker,
    cli: selected("cli"),
    rust,
    plugin,
    packages: [...packages].sort((a, b) => a.localeCompare(b)),
    wasm,
    adaptive,
    tests,
    bindings: [plugin, wasm, docker].filter(Boolean).length > 1,
    simulation: selected("simulation"),
  };
}

if (import.meta.main) console.log(JSON.stringify(ciPlan(...process.argv.slice(2))));
