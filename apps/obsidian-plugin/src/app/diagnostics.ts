import type { App } from "obsidian";
import { replacementDiagnostics } from "../adapters/replacements/diagnostics";

// Use shareable English labels and observations only. Never return paths, file contents or raw errors.
export interface DiagnosticResult {
  name: string;
  expected: string;
  actual: string;
  detail?: string;
}

export interface DiagnosticSuite {
  name: string;
  run(app: App): Promise<readonly DiagnosticResult[]>;
}

export const diagnosticSuites: readonly DiagnosticSuite[] = [replacementDiagnostics];

export async function runDiagnostics(
  app: App,
  suites: readonly DiagnosticSuite[],
): Promise<DiagnosticResult[]> {
  const results: DiagnosticResult[] = [];
  // Run sequentially so checks that share resources cannot interfere with each other.
  for (const suite of suites) {
    try {
      const checks = await suite.run(app);
      for (const check of checks) {
        results.push({ ...check, name: `${suite.name} / ${check.name}` });
      }
    } catch {
      results.push({
        name: suite.name,
        expected: "Completed",
        actual: "Could not complete checks",
      });
    }
  }
  return results;
}
