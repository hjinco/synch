import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { root, runReport } from "./main";
import { checkoutReportPath } from "./comparison-sample";
import { validateReport } from "../reporting/report";

// Read the pinned scenario verbatim. A generated workload ID is not a CLI preset.
const [template, index, output] = process.argv.slice(2);
const report: unknown = JSON.parse(await readFile(join(root, checkoutReportPath), "utf8"));
validateReport(report);
if (report.kind !== "run" || !report.scenarios[Number(index)] || !output) {
  throw new Error("Invalid comparison checkout metadata");
}
await runReport(
  {
    ...report,
    options: { ...report.options, iterations: 1, warmup: 0 },
    scenarios: [{ ...report.scenarios[Number(index)], samples: [] }],
  },
  output,
  template,
);
