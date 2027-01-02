export type BillingWebPage = "upgrade" | "billing";
export type BillingWebLocale = "en" | "ko" | "ja" | "zh-cn" | "zh-tw" | "de";

const BILLING_WEB_LOCALES: ReadonlySet<string> = new Set<BillingWebLocale>([
  "en",
  "ko",
  "ja",
  "zh-cn",
  "zh-tw",
  "de",
]);

export function toBillingWebLocale(locale: string): BillingWebLocale {
  return BILLING_WEB_LOCALES.has(locale) ? (locale as BillingWebLocale) : "en";
}

export function buildBillingWebPageUrl(
  apiBaseUrl: string,
  page: BillingWebPage,
  locale: string,
  organizationId?: string,
): string {
  const webLocale = toBillingWebLocale(locale);
  const path = webLocale === "en" ? `/${page}` : `/${webLocale}/${page}`;
  const url = new URL(path, inferWebBaseUrl(apiBaseUrl));
  if (organizationId) url.searchParams.set("organizationId", organizationId);
  return url.toString();
}

function inferWebBaseUrl(apiBaseUrl: string): string {
  const url = new URL(apiBaseUrl);
  const host = url.hostname.toLowerCase();

  if (host === "api.synch.run" || host.endsWith(".api.synch.run")) {
    return "https://synch.run";
  }

  if (
    (host === "127.0.0.1" || host === "localhost") &&
    url.port === "8787"
  ) {
    return "http://localhost:4321";
  }

  return "https://synch.run";
}
