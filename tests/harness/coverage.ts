import { appendFileSync } from "node:fs";

export function recordPass(host: string, name: string) {
  const report = process.env.SYNCH_CASE_REPORT;
  if (report) appendFileSync(report, JSON.stringify({ host, name }) + "\n");
}
