import { getLanguage } from "obsidian";
import type { VaultPasswordValidation } from "@synch/vault-crypto";

import { messages } from "./messages";
import type {
  SynchErrorContextKey,
  SynchLanguagePreference,
  SynchLocale,
  SynchMessageKey,
} from "./types";

export type {
  SynchErrorContextKey,
  SynchLanguagePreference,
  SynchLocale,
  SynchMessageKey,
} from "./types";

let languagePreference: SynchLanguagePreference = "auto";

export function normalizeSynchLanguagePreference(
  value: unknown,
): SynchLanguagePreference {
  if (
    typeof value === "string" &&
    (value === "auto" || Object.prototype.hasOwnProperty.call(messages, value))
  ) {
    return value as SynchLanguagePreference;
  }
  return "auto";
}

export function getSynchLanguagePreference(): SynchLanguagePreference {
  return languagePreference;
}

export function setSynchLanguagePreference(
  value: SynchLanguagePreference,
): void {
  languagePreference = normalizeSynchLanguagePreference(value);
}

export function getSynchLocale(): SynchLocale {
  if (languagePreference !== "auto") {
    return languagePreference;
  }
  const language = getLanguage().toLowerCase();
  if (language === "ko" || language.startsWith("ko-")) return "ko";
  if (language === "ja" || language.startsWith("ja-")) return "ja";
  if (language === "de" || language.startsWith("de-")) return "de";
  if (language === "uk" || language.startsWith("uk-")) return "uk";
  if (language === "ru" || language.startsWith("ru-")) return "ru";
  if (language === "zh-tw" || language === "zh-hk" || language === "zh-hant" || language.startsWith("zh-hant-")) return "zh-tw";
  if (language === "zh" || language === "zh-cn" || language === "zh-sg" || language === "zh-hans" || language.startsWith("zh-hans-")) return "zh-cn";
  return "en";
}

export function t<K extends SynchMessageKey>(
  key: K,
  params?: Parameters<Extract<(typeof messages.en)[K], (...args: never[]) => unknown>>[0],
): string {
  const localeMessages = messages[getSynchLocale()] as Partial<
    Record<SynchMessageKey, (typeof messages.en)[SynchMessageKey]>
  >;
  const value = localeMessages[key] ?? messages.en[key];
  if (typeof value === "function") {
    return value(params as never);
  }
  return value;
}

const ERROR_CODE_KEYS: Readonly<Record<string, SynchMessageKey>> = {
  cursor_ahead_of_server: "sync.cursorMismatch",
  sync_paused: "error.code.sync_paused",
  sharing_suspended: "error.code.sharing_suspended",
  quota_exceeded: "error.code.quota_exceeded",
  vault_name_exists: "error.code.vault_name_exists",
  vault_limit_exceeded: "error.code.vault_limit_exceeded",
  vault_access_denied: "error.code.vault_access_denied",
};

function extractErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) {
    return null;
  }
  return typeof error.code === "string" ? error.code.trim() || null : null;
}

export function formatErrorNotice(
  error: unknown,
  contextKey: SynchErrorContextKey,
): string {
  const code = extractErrorCode(error);
  if (code) {
    const key = ERROR_CODE_KEYS[code];
    if (typeof key === "string") {
      return t(key);
    }
    return t("error.unknownCode", { context: t(contextKey), code });
  }

  const message = error instanceof Error ? error.message : String(error);
  return t("error.detail", { context: t(contextKey), message });
}

export function formatVaultPasswordValidationError(
  validation: Extract<VaultPasswordValidation, { ok: false }>,
): string {
  switch (validation.code) {
    case "required":
      return t("vault.passwordRequired");
    case "outer_spaces":
      return t("vault.passwordNoOuterSpaces");
    case "min_length":
      return t("vault.passwordMinLength", { count: validation.count ?? 0 });
    case "max_length":
      return t("vault.passwordMaxLength", { count: validation.count ?? 0 });
    case "too_weak":
      return t("vault.passwordTooWeak");
    case "repeated_character":
      return t("vault.passwordRepeated");
    case "simple_sequence":
      return t("vault.passwordSequence");
  }
}
