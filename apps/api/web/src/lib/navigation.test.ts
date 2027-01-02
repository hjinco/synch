import { describe, expect, it, vi } from "bun:test";
import { authReturnTo, authSwitchPath, supportedReturnUri } from "./navigation";
import { getLocale, normalizeLocale, translator } from "./i18n";
import { localizedBillingUrl } from "./organizations";
import { responseError } from "./api";

describe("authentication navigation", () => {
  it("preserves the device code and Obsidian return URI across sign-in", () => {
    const device =
      "http://localhost:3000/device?user_code=ABCD-EFGH&return_uri=obsidian%3A%2F%2Fsynch-device-login&lang=ko";
    expect(
      authReturnTo(
        "ko",
        `http://localhost:3000/signin?return_to=${encodeURIComponent(device)}`,
      ),
    ).toBe(device);
  });
  it.each([
    "https://evil.example",
    "//evil.example/path",
    "javascript:alert(1)",
    "http://localhost:3001/vaults",
    "   ",
  ])("rejects unsafe return destination %s", (destination) => {
    expect(
      authReturnTo(
        "ko",
        `http://localhost:3000/signin?return_to=${encodeURIComponent(destination)}`,
      ),
    ).toBe("http://localhost:3000/vaults?lang=ko");
  });
  it("keeps the device destination on the browser host when switching auth pages", () => {
    const browserOrigin = "http://127.0.0.1:8787";
    const device = browserOrigin + "/device?user_code=ABCD&lang=ko";
    const link = authSwitchPath("/signup", "ko", "?" + new URLSearchParams({ callbackURL: device }));
    expect(link.startsWith("/signup?")).toBe(true);
    expect(authReturnTo("ko", new URL(link, browserOrigin).href)).toBe(device);
  });
  it("only allows the registered Obsidian callback", () => {
    expect(supportedReturnUri("obsidian://synch-device-login")).toBe(
      "obsidian://synch-device-login",
    );
    for (const uri of [
      null,
      "https://example.com",
      "obsidian://open",
      "obsidian://synch-device-login?x=1",
    ])
      expect(supportedReturnUri(uri)).toBe("");
  });
});
it("normalizes supported language variants and loads translated parameters", async () => {
  expect(normalizeLocale("zh-Hant-TW")).toBe("zh-tw");
  expect(normalizeLocale("ko-KR")).toBe("ko");
  expect(normalizeLocale("uk-UA")).toBe("uk");
  expect(normalizeLocale("ru-RU")).toBe("ru");
  expect(normalizeLocale("fr-FR")).toBe("");
  const t = await translator("vaults", "ko");
  expect(t("title")).toBe("원격 vault");
  expect(t("passwordMinLength", { count: 3 })).toContain("3");
  const ukT = await translator("vaults", "uk");
  expect(ukT("title")).toBe("Віддалені сховища");
  const ruT = await translator("vaults", "ru");
  expect(ruT("title")).toBe("Удалённые хранилища");
});
it("honors explicit language, then the browser's supported preferences", () => {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["fr-FR", "zh-MO", "de"]);
  expect(getLocale("?lang=ja")).toBe("ja");
  expect(getLocale("?lang=uk")).toBe("uk");
  expect(getLocale("?lang=ru")).toBe("ru");
  expect(getLocale("?lang=unsupported")).toBe("zh-tw");
  expect(getLocale("")).toBe("zh-tw");
  expect(normalizeLocale("zh-Hans-HK")).toBe("zh-cn");
});

it("falls back to default English billing URLs for locales without localized billing pages", () => {
  expect(localizedBillingUrl("https://synch.run/billing?organizationId=org-1", "ko")).toBe(
    "https://synch.run/ko/billing?organizationId=org-1",
  );
  expect(localizedBillingUrl("https://synch.run/billing?organizationId=org-1", "uk")).toBe(
    "https://synch.run/billing?organizationId=org-1",
  );
  expect(localizedBillingUrl("https://synch.run/billing?organizationId=org-1", "ru")).toBe(
    "https://synch.run/billing?organizationId=org-1",
  );
});

it("substitutes user-provided text literally", async () => {
  const t = await translator("vaults", "ko");
  expect(t("vaultActions", { name: "$& {name}" })).toContain("$& {name}");
});

it.each(["en", "de", "ja", "ko", "zh-cn", "zh-tw", "uk", "ru"] as const)(
  "exposes scoped row and account menu labels preserving visible text in %s",
  async (locale) => {
    const orgT = await translator("organizations", locale);
    const vaultsT = await translator("vaults", locale);
    expect(orgT("accountMenu", { name: "Alice" })).toContain("Alice");
    expect(vaultsT("accountMenu", { name: "Alice" })).toBe(orgT("accountMenu", { name: "Alice" }));
    expect(orgT("roleFor", { name: "Alice" })).toContain("Alice");
    expect(orgT("removeMember", { name: "Alice" }).startsWith(orgT("remove"))).toBe(true);
    expect(orgT("removeMember", { name: "Alice" })).toContain("Alice");
    expect(orgT("resendInvitation", { email: "bob@example.com" }).startsWith(orgT("resend"))).toBe(true);
    expect(orgT("resendInvitation", { email: "bob@example.com" })).toContain("bob@example.com");
    expect(orgT("cancelInvitation", { email: "bob@example.com" }).startsWith(orgT("cancel"))).toBe(true);
    expect(orgT("cancelInvitation", { email: "bob@example.com" })).toContain("bob@example.com");
  },
);

it("keeps structured API error objects out of rendered messages", () => {
  expect(
    responseError({ error: { message: "Denied" } }, "Fallback", 403).message,
  ).toBe("Denied");
  expect(responseError({ error: { code: "x" } }, "Fallback", 400).message).toBe(
    "Fallback",
  );
});
