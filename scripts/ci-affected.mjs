import { spawnSync } from "node:child_process";
import { ciPlan } from "./ci-plan.mjs";

const [task, ...args] = process.argv.slice(2);
const plan = ciPlan();
const allClients = plan.plugin && !plan.packages.length;
const filters = plan.packages.map(name => "--filter=" + name);

if (task === "test") {
  // These suites have their own services and setup outside recursive package tests.
  const separate = [];
  if (plan.api) {
    for (const suite of ["web", "unit", "integration:cloudflare", "e2e:bun"]) {
      separate.push("pnpm -C apps/api test:" + suite);
    }
  }
  if (plan.sync) separate.push("pnpm test:integration:sync", "pnpm test:integration:native", "pnpm test:integration:adaptive", "pnpm test:e2e");
  if (plan.simulation) separate.push("pnpm test:integration:rust", "pnpm test:simulation");
  if (plan.api || plan.dockerOnly) separate.push("SYNC_UPGRADE_MATRIX=1 pnpm test:integration:upgrade");
  if (separate.length) {
    console.log("CI runs these suites separately.");
    console.log(separate.join("\n"));
  }
}

if (allClients) {
  if (!plan.api || task === "test") filters.push("--filter=!@synch/api");
} else if (task === "typecheck" && plan.api) {
  filters.push("--filter=@synch/api");
} else if (!filters.length || (task === "test" && !plan.plugin)) {
  console.log("No affected packages with a " + task + " script.");
  process.exit(0);
}

const pnpm = process.env.npm_execpath ?? "pnpm";
const [command, ...prefix] = /\.[cm]?js$/i.test(pnpm) ? [process.env.npm_node_execpath ?? "node", pnpm] : [pnpm];
const parallel = task === "test" ? ["--parallel"] : [];
const result = spawnSync(command, [...prefix, "-r", "--if-present", ...parallel, ...filters, "run", task, ...args], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
