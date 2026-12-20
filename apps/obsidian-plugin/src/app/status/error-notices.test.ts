import { beforeEach, describe, expect, it } from "bun:test";
import { resetObsidianMocks } from "../../test-stubs/obsidian";

import { RemoteVaultInputError } from "@synch/sync-client/remote";
import { t } from "../../i18n";
import { formatSynchErrorNotice } from "./error-notices";

describe("formatSynchErrorNotice", () => {
  beforeEach(resetObsidianMocks);

  it("localizes coded remote vault input errors", () => {
    const invalidPassword = {
      kind: "invalid_password",
      validation: { ok: false, code: "too_weak", message: "Password is too weak." },
    } as const;
    for (const [issue, key] of [
      [{ kind: "name_required" }, "vault.nameRequired"],
      [{ kind: "password_mismatch" }, "vault.passwordMismatch"],
      [invalidPassword, "vault.passwordTooWeak"],
    ] as const) {
      const notice = formatSynchErrorNotice(
        new RemoteVaultInputError(issue),
        "error.vaultCreation",
      );
      expect(notice).toBe(
        t("error.detail", { context: t("error.vaultCreation"), message: t(key) }),
      );
    }
  });

  it("passes other errors through to the shared formatter", () => {
    const passedThrough = formatSynchErrorNotice(new Error("boom"), "error.vaultCreation");
    expect(passedThrough).toBe(
      t("error.detail", {
        context: t("error.vaultCreation"),
        message: "boom",
      }),
    );
    expect(passedThrough).toContain("boom");

    expect(
      formatSynchErrorNotice(
        Object.assign(new Error("server cursor details"), {
          code: "cursor_ahead_of_server",
        }),
        "error.vaultCreation",
      ),
    ).toBe(t("sync.cursorMismatch"));
  });
});
