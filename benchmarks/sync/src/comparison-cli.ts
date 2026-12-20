import { checkoutReportPath } from "./comparison-sample";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { options, root, runReport } from "./cli";
import { validateReport } from "./report";

// The parent captures metadata after staging the frozen driver into this checkout.
const [template, ...args] = process.argv.slice(2);
const config = options(args);
const report: unknown = JSON.parse(await readFile(join(root, checkoutReportPath), "utf8"));
validateReport(report);
if (report.kind !== "run" || report.runtime !== config.runtime)
  throw new Error("Invalid comparison checkout metadata");
await runReport(
  {
    ...report,
    options: { ...report.options, iterations: config.iterations, warmup: config.warmup },
    scenarios: config.groups.map((group) => ({ ...group, samples: [] })),
  },
  config.output,
  template,
);
