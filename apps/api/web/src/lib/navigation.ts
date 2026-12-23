import { isLocalizedPath } from "./i18n";

export function localUrl(
  path: string,
  locale: string,
  values: Record<string, string> = {},
): string {
  const url = new URL(path, location.origin);
  url.searchParams.set("lang", locale);
  for (const [key, value] of Object.entries(values)) url.searchParams.set(key, value);
  return url.toString();
}

function requestedReturnTo(params: URLSearchParams): string {
  return params.get("return_to") || params.get("callbackURL") || "";
}

// The link stays on the browser's origin, including behind a TLS proxy.
// Validate the destination against that origin when the browser uses it.
export function authSwitchPath(
  path: "/signin" | "/signup",
  locale: string,
  search: string,
): string {
  const params = new URLSearchParams({ lang: locale });
  const requested = requestedReturnTo(new URLSearchParams(search));
  if (requested) params.set("return_to", requested);
  return `${path}?${params}`;
}

export function authReturnTo(locale: string, href = location.href): string {
  const current = new URL(href);
  const requested = requestedReturnTo(current.searchParams);
  const fallback = new URL("/vaults", current.origin);
  fallback.searchParams.set("lang", locale);
  if (!requested.trim()) return fallback.toString();
  try {
    const parsed = new URL(requested, current);
    if (parsed.origin !== current.origin) return fallback.toString();
    if (
      current.searchParams.has("lang") &&
      !parsed.searchParams.has("lang") &&
      isLocalizedPath(parsed.pathname)
    ) {
      parsed.searchParams.set("lang", locale);
    }
    return parsed.toString();
  } catch {
    return fallback.toString();
  }
}

export function signIn(locale: string): void {
  location.assign(localUrl("/signin", locale, { return_to: location.href }));
}

export function supportedReturnUri(value: string | null): string {
  return value === "obsidian://synch-device-login" ? value : "";
}
