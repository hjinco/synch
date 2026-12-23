import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { cases as scenarios } from "../tests/contracts/typescript/catalog.ts";

// Declare required runs independently of test discovery. A renamed or filtered
// test must not silently turn a required host into an unsupported one.
const samples = new Map([
  ["native-plugin", ["independent-offline-restarts"]],
  [
    "plugin",
    [
      "automatic-save",
      "four-automatic-replicas",
      "recover-missed-save",
      "three-offline-editors",
      "independent-offline-restarts",
      "four-ordered-editors",
      "rename-before-edit",
      "edit-before-rename",
      "reuse-moved-name",
      "edit-after-offline-restart",
      "save-between-offline-restarts",
      "save-unchanged-note",
      "delete-last-note",
    ],
  ],
]);
const suites = {
  runtime: ["rust"],
  wasm: ["self-host", "cloudflare", "legacy"],
  cli: ["native-self-host", "native-cloudflare"],
  obsidian: ["plugin"],
  interop: ["native-plugin"],
};

export function coverage(suite, cases, results) {
  if (!Object.hasOwn(suites, suite)) throw new Error("Unknown suite: " + suite);
  const hosts = suites[suite];
  const names = new Set(cases.map((c) => c.name));
  if (!names.size || names.size !== cases.length)
    throw new Error("Empty or duplicate shared scenarios");
  for (const host of hosts) {
    for (const sample of samples.get(host) ?? []) {
      if (!names.has(sample)) throw new Error("Missing required shared scenario: " + sample);
    }
  }
  const passed = new Set();
  for (const { host, name } of results) {
    const key = host + "/" + name;
    if (!hosts.includes(host) || !names.has(name)) throw new Error("Unknown run: " + key);
    if (passed.has(key)) throw new Error("Duplicate run: " + key);
    passed.add(key);
  }
  const missing = [];
  const rows = cases.map(({ name, legacy }) => {
    const cells = hosts.map((host) => {
      const key = host + "/" + name;
      if (passed.has(key)) return "passed";
      if (host === "legacy" && !legacy) return "unsupported";
      if (samples.has(host) && !samples.get(host).includes(name)) return "outside sample";
      missing.push(key);
      return "**missing**";
    });
    return [name, ...cells];
  });
  const header = ["Scenario", ...hosts];
  const table = [header, header.map(() => "---"), ...rows]
    .map((row) => "| " + row.join(" | ") + " |")
    .join("\n");
  return { missing, table };
}

if (import.meta.main) {
  const { SYNCH_CASE_REPORT: path, GITHUB_STEP_SUMMARY: summary } = process.env;
  if (!path) throw new Error("Set SYNCH_CASE_REPORT to the current job's result file");
  const results = existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
  const { missing, table } = coverage(process.argv[2], scenarios, results);
  console.log(table);
  if (summary) appendFileSync(summary, "### Shared sync coverage\n\n" + table + "\n");
  if (missing.length) throw new Error("Missing required runs: " + missing.join(", "));
}
