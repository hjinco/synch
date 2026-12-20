import { type App, Modal, Platform, type PluginManifest, Setting, apiVersion } from "obsidian";
import { diagnosticSuites, runDiagnostics, type DiagnosticResult, type DiagnosticSuite } from "../../app/diagnostics";
import { LiveRegionAnnouncer } from "../live-region";
import { addReportArea, copyReport } from "./diagnostic-report";

function platformName(): string {
  if (Platform.isIosApp) return "iOS";
  if (Platform.isAndroidApp) return "Android";
  if (Platform.isMacOS) return "macOS";
  if (Platform.isWin) return "Windows";
  if (Platform.isLinux) return "Linux";
  return "Desktop";
}

function formatReport(manifest: PluginManifest, results: DiagnosticResult[]): string {
  const lines = [
    `${manifest.name} ${manifest.version} · Obsidian API ${apiVersion} · ${platformName()}`,
    "",
  ];
  if (!results.length) return [...lines, "No diagnostic checks are available in this version."].join("\n");

  const failures = results.filter(r => r.actual !== r.expected);
  const passes = results.filter(r => r.actual === r.expected);
  lines.push(`${passes.length} passed, ${failures.length} failed`, "");
  for (const { name, expected, actual, detail } of [...failures, ...passes]) {
    if (expected === actual) {
      lines.push(`[PASS] ${name}`);
    } else {
      lines.push(`[FAIL] ${name}`, `  Expected: ${expected}`, `  Actual:   ${actual}`);
    }
    if (detail) lines.push(`  ${detail}`);
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

export class DiagnosticsModal extends Modal {
  private generation = 0;
  private announcer: LiveRegionAnnouncer | null = null;

  constructor(
    app: App,
    private readonly manifest: PluginManifest,
    private readonly suites: readonly DiagnosticSuite[] = diagnosticSuites,
  ) {
    super(app);
  }

  onOpen(): void {
    this.announcer?.destroy();
    this.announcer = new LiveRegionAnnouncer(this.modalEl);
    void this.run();
  }

  private async run(): Promise<void> {
    const generation = ++this.generation;
    const { contentEl } = this;
    contentEl.empty();
    new Setting(contentEl).setName("Plugin diagnostics").setHeading();
    const area = addReportArea(contentEl, "Running checks…", this.suites.length ? 17 : 5);
    this.announcer?.polite("Running checks…", { repeat: true });
    const actions = new Setting(contentEl);
    actions.settingEl.addClass("synch-diagnostics-actions");
    actions.addButton(button => button.setButtonText("Close").onClick(() => this.close()));

    const results = await runDiagnostics(this.app, this.suites);
    if (generation !== this.generation) return;
    const report = formatReport(this.manifest, results);
    area.value = report;
    if (!results.length) {
      this.announcer?.polite("No diagnostic checks are available in this version.", { repeat: true });
    } else {
      const failures = results.filter(r => r.actual !== r.expected).length;
      const passes = results.length - failures;
      this.announcer?.polite(`Diagnostics complete: ${passes} passed, ${failures} failed.`, { repeat: true });
    }
    if (this.suites.length) {
      actions.addButton(button => button.setButtonText("Run again").onClick(() => this.run()));
    }
    actions.addButton(button => button.setButtonText("Copy report").setCta()
      .onClick(() => copyReport(report, area, {
        copied: "Report copied.",
        copyFailed: "Copy the selected report manually.",
      })));
  }

  onClose(): void {
    this.generation++;
    this.announcer?.destroy();
    this.announcer = null;
    this.contentEl.empty();
  }
}
