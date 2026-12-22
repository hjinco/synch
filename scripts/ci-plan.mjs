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
  const targets = Object.keys(config.tasks).filter(name => name.startsWith("//#ci:"));
  const turbo = fileURLToPath(import.meta.resolve("turbo"));
  const result = JSON.parse(execFileSync(process.execPath, [
    "--no-env-file", turbo, "query", "affected", "--base", base, "--head", head,
    "--tasks", ...targets, "//#lint", "typecheck",
  ], { encoding: "utf8", stdio: "pipe" }));
  if (result.errors?.length) throw new Error(JSON.stringify(result.errors));
  return result.data.affectedTasks.items;
}

export function ciPlan(base = "origin/main", head = "HEAD") {
  const tasks = affectedTasks(base, head);
  const names = new Set(tasks?.map(task => task.fullName));
  const all = !tasks || names.has("//#ci:plan");
  const selected = suite => all || names.has("//#ci:" + suite);
  const vault = selected("vault");
  const api = vault || selected("api");

  // The Wasm and shared tooling gates cover all clients. Otherwise Turbo
  // follows workspace dependencies to the individual TypeScript consumers.
  const packages = new Set();
  if (!selected("clients")) {
    for (const task of tasks) {
      const name = task.package.name;
      if (task.name === "typecheck" && name.startsWith("@synch/") && name !== "@synch/api") {
        packages.add(name);
      }
    }
    // The harness also imports API and plugin files outside the pnpm graph.
    if (selected("sync")) packages.add("@synch/sync-tests");
  }
  const clients = [...packages].sort((a, b) => a.localeCompare(b));

  return {
    lint: all || names.has("//#lint"),
    api,
    vault,
    // API CI already upgrades the image built from the refreshed vendor commit.
    dockerOnly: !api && selected("docker"),
    cli: selected("cli"),
    rust: selected("rust"),
    // The sync workflow typechecks its own harness.
    plugin: selected("clients") || clients.some(name => name !== "@synch/sync-tests"),
    packages: clients,
    sync: selected("sync"),
    simulation: selected("simulation"),
  };
}

if (import.meta.main) console.log(JSON.stringify(ciPlan(...process.argv.slice(2))));
