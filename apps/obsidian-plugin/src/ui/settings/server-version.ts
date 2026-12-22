import type { Setting } from "obsidian";

import { checkServerHealth } from "../../adapters/server-health";
import { t } from "../../i18n";

async function fetchServerVersion(base: string): Promise<string | null> {
  const result = await checkServerHealth(base);
  return result.ok ? result.version : null;
}

// Share a request across settings re-renders until the tab closes.
export class ServerVersionRow {
  private current?: { base: string; result: Promise<string | null> };

  private load(base: string): { base: string; result: Promise<string | null> } {
    if (this.current?.base !== base) {
      this.current = { base, result: fetchServerVersion(base) };
    }
    return this.current;
  }

  render(setting: Setting, base: string): void {
    const request = this.load(base);
    setting.setDesc(t("loading"));
    void request.result.then((version) => {
      if (this.current === request) setting.setDesc(version ?? t("server.versionUnknown"));
    });
  }

  renderSummary(setting: Setting, base: string, includeVersion: boolean): void {
    setting.setDesc(base);
    if (!includeVersion) return;
    const request = this.load(base);
    void request.result.then((version) => {
      if (this.current === request) {
        const suffix = version ?? t("server.versionUnknown");
        setting.setDesc(`${base} (${suffix})`);
      }
    });
  }
}
