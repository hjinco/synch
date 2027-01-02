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

  render(setting: Setting, base: string, description?: string): void {
    if (this.current?.base !== base) {
      this.current = { base, result: fetchServerVersion(base) };
    }
    const request = this.current;
    setting.setDesc(description ?? t("loading"));
    void request.result.then((version) => {
      if (this.current !== request) return;
      const label = version ?? t("server.versionUnknown");
      setting.setDesc(description ? `${description} · ${label}` : label);
    });
  }
}
