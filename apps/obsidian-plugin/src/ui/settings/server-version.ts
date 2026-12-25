import type { Setting } from "obsidian";

import { defaultHttpClient, stripTrailingSlash } from "../../adapters/http";
import { t } from "../../i18n";

async function fetchServerVersion(base: string): Promise<string | null> {
  try {
    const response = await defaultHttpClient.request({ url: `${stripTrailingSlash(base)}/health` });
    if (response.status !== 200) return null;
    const body = response.json as Record<string, unknown> | null;
    if (body?.ok !== true || body.service !== "synch-api") return null;
    const version = body.version;
    return typeof version === "string" && /^[a-zA-Z0-9.+-]{1,64}$/.test(version)
      ? version : null;
  } catch {
    return null;
  }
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
