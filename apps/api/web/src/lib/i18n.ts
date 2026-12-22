import { isOrganizationVaultsPath } from "../../../src/server/http/public-ui-paths.mjs";
import english from "../locales/en.json";

export type Page = Exclude<keyof typeof english, "account">;
type AccountKey = keyof typeof english.account;
type AuthenticatedPage = "vaults" | "organizations" | "invitations" | "device";
export type MessageKey<P extends Page> = P extends Page
  ? (keyof (typeof english)[P] & string) | (P extends AuthenticatedPage ? AccountKey : never)
  : never;
export type Translator<P extends Page> = (
  key: MessageKey<P>,
  params?: Record<string, string | number>,
) => string;
export interface PageProps<P extends Page> {
  t: Translator<P>;
  locale: string;
}
const loaders = import.meta.glob<{
  default: Record<string, Record<string, string>>;
}>(["../locales/*.json", "!../locales/en.json"]);

export function isLocalizedPath(pathname: string): boolean {
  const page = pathname.replace(/^\/|\/$/g, "");
  return isOrganizationVaultsPath(pathname) || (page !== "account" && Object.hasOwn(english, page));
}

const AUTHENTICATED_PAGES = new Set<Page>(["vaults", "organizations", "invitations", "device"]);

function catalog(page: Page, messages: Record<string, Record<string, string>>) {
  return AUTHENTICATED_PAGES.has(page)
    ? { ...messages.account, ...messages[page] }
    : messages[page];
}

export function normalizeLocale(candidate: string | null | undefined): string {
  if (!candidate) return "";
  try {
    const locale = new Intl.Locale(candidate);
    if (locale.language === "zh")
      return locale.maximize().script === "Hant" ? "zh-tw" : "zh-cn";
    return ["en", "ko", "ja", "de"].includes(locale.language)
      ? locale.language
      : "";
  } catch {
    return "";
  }
}

export function getLocale(
  search = location.search,
  languages: readonly string[] = [...navigator.languages, navigator.language],
): string {
  const requested = normalizeLocale(new URLSearchParams(search).get("lang"));
  if (requested) return requested;
  for (const language of languages) {
    const locale = normalizeLocale(language);
    if (locale) return locale;
  }
  return "en";
}

export async function pageMessages<P extends Page>(
  page: P,
  locale: string,
): Promise<Record<string, string>> {
  const fallback = catalog(page, english);
  let messages = fallback;
  const loader = locale !== "en" && loaders[`../locales/${locale}.json`];
  if (loader) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const loaded = await Promise.race([
        loader(),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 3000);
        }),
      ]);
      if (loaded) messages = catalog(page, loaded.default) ?? fallback;
    } catch {
      // A failed locale chunk must never block authentication or key setup.
    } finally {
      clearTimeout(timer);
    }
  }
  return messages;
}

export function pageTranslator<P extends Page>(page: P, messages: Record<string, string>): Translator<P> {
  const fallback = catalog(page, english);
  return (key, params = {}) => {
    const template = messages[key] || fallback[key] || key;
    return template.replace(/\{(\w+)\}/g, (placeholder, name: string) =>
      Object.hasOwn(params, name) ? String(params[name]) : placeholder,
    );
  };
}

export async function translator<P extends Page>(page: P, locale: string): Promise<Translator<P>> {
  return pageTranslator(page, await pageMessages(page, locale));
}
