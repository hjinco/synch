import { beforeEach, describe, expect, it } from "bun:test";
import { resetObsidianMocks, setLanguage } from "../test-stubs/obsidian";

import {
  formatErrorNotice,
  getSynchLanguagePreference,
  getSynchLocale,
  normalizeSynchLanguagePreference,
  setSynchLanguagePreference,
  t,
} from "./index";
import { messages } from "./messages";

describe("Synch i18n", () => {
  beforeEach(() => {
    resetObsidianMocks();
    setSynchLanguagePreference("auto");
  });

  it.each([
    ["fr", "en", "Sync"],
    ["ko-KR", "ko", "동기화"],
    ["ja-JP", "ja", "同期"],
    ["zh-CN", "zh-cn", "同步"],
    ["zh-TW", "zh-tw", "同步"],
    ["de-DE", "de", "Synchronisierung"],
    ["uk-UA", "uk", "Синхронізація"],
    ["ru-RU", "ru", "Синхронизация"],
  ] as const)("maps Obsidian language %s to locale %s and its sync label", (language, locale, label) => {
    setLanguage(language);

    expect(getSynchLocale()).toBe(locale);
    expect(t("sync.label")).toBe(label);
  });

  it("overrides Obsidian language when an explicit plugin language is selected", () => {
    setLanguage("en");

    setSynchLanguagePreference("uk");
    expect(getSynchLanguagePreference()).toBe("uk");
    expect(getSynchLocale()).toBe("uk");
    expect(t("sync.label")).toBe("Синхронізація");

    setSynchLanguagePreference("ru");
    expect(getSynchLanguagePreference()).toBe("ru");
    expect(getSynchLocale()).toBe("ru");
    expect(t("sync.label")).toBe("Синхронизация");

    setSynchLanguagePreference("auto");
    expect(getSynchLocale()).toBe("en");
    expect(t("sync.label")).toBe("Sync");
  });

  it("normalizes unknown language preferences to auto", () => {
    expect(normalizeSynchLanguagePreference("uk")).toBe("uk");
    expect(normalizeSynchLanguagePreference("ru")).toBe("ru");
    expect(normalizeSynchLanguagePreference("auto")).toBe("auto");
    expect(normalizeSynchLanguagePreference("fr")).toBe("auto");
    expect(normalizeSynchLanguagePreference("constructor")).toBe("auto");
    expect(normalizeSynchLanguagePreference(null)).toBe("auto");
  });

  it("defines every English message key in Ukrainian and Russian and formats plurals", () => {
    const englishKeys = Object.keys(messages.en);
    expect(Object.keys(messages.uk)).toEqual(expect.arrayContaining(englishKeys));
    expect(Object.keys(messages.ru)).toEqual(expect.arrayContaining(englishKeys));

    setSynchLanguagePreference("uk");
    expect(t("conflict.badge", { count: 1 })).toBe("1 конфлікт");
    expect(t("conflict.badge", { count: 2 })).toBe("2 конфлікти");
    expect(t("conflict.badge", { count: 5 })).toBe("5 конфліктів");
    expect(t("conflict.badge", { count: 11 })).toBe("11 конфліктів");
    expect(t("conflict.badge", { count: 21 })).toBe("21 конфлікт");

    setSynchLanguagePreference("ru");
    expect(t("conflict.badge", { count: 1 })).toBe("1 конфликт");
    expect(t("conflict.badge", { count: 2 })).toBe("2 конфликта");
    expect(t("conflict.badge", { count: 5 })).toBe("5 конфликтов");
    expect(t("conflict.badge", { count: 11 })).toBe("11 конфликтов");
    expect(t("conflict.badge", { count: 21 })).toBe("21 конфликт");
  });

  it("localizes cursor mismatch errors without exposing the server message", () => {
    setLanguage("ko-KR");

    expect(
      formatErrorNotice(
        Object.assign(new Error("server cursor details"), {
          code: "cursor_ahead_of_server",
        }),
        "error.autoSync",
      ),
    ).toBe(
      "이 기기의 동기화 기록이 원격 vault와 일치하지 않아 동기화를 중지했습니다. 다시 동기화하려면 Synch 설정에서 원격 vault의 연결을 해제한 후 다시 연결하세요.",
    );
  });

  it("localizes the context for other errors", () => {
    setLanguage("ko-KR");

    expect(formatErrorNotice(new Error("request failed"), "error.autoSync")).toBe(
      "자동 동기화 실패: request failed",
    );
  });

  it("localizes notification messages with dynamic values", () => {
    setLanguage("ko-KR");

    expect(t("auth.openingBrowser", { code: "ABCD-EFGH" })).toBe(
      "기기 로그인을 위해 브라우저를 여는 중...\n코드: ABCD-EFGH",
    );
    expect(t("sync.conflictLocalSaved", { path: "메모/충돌.md" })).toBe(
      '동기화 충돌이 감지되었습니다. 로컬 변경 사항을 "메모/충돌.md"에 저장했습니다.',
    );
  });

  it.each([
    ["en", "en"],
    ["ko", "ko-KR"],
    ["ja", "ja-JP"],
    ["de", "de-DE"],
    ["zh-tw", "zh-TW"],
    ["zh-cn", "zh-CN"],
    ["uk", "uk-UA"],
    ["ru", "ru-RU"],
  ] as const)("maps documented backend error codes in %s without exposing raw server strings", (_locale, language) => {
    setLanguage(language);
    const codes = [
      "sync_paused",
      "sharing_suspended",
      "quota_exceeded",
      "vault_name_exists",
      "vault_limit_exceeded",
      "vault_access_denied",
      "cursor_ahead_of_server",
    ] as const;

    for (const code of codes) {
      const result = formatErrorNotice(
        Object.assign(new Error("raw english server message"), { code }),
        "error.autoSync",
      );
      expect(result).not.toContain("raw english server message");
      expect(result.length).toBeGreaterThan(0);
    }
  });

  it.each(["unknown_future_code", "constructor"])("localizes unknown error code %s", (code) => {
    setLanguage("ko-KR");

    const result = formatErrorNotice(
      Object.assign(new Error("raw english server message"), { code }),
      "error.autoSync",
    );
    expect(result).toBe(
      t("error.unknownCode", { context: t("error.autoSync"), code }),
    );
    expect(result).not.toContain("raw english server message");
  });
});
