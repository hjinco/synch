import { redirect, type ParsedLocation } from "@tanstack/react-router";
import type { AuthRequestContext } from "../../../src/server/modules/auth/pages/data";
import { getLocale, pageMessages } from "../lib/i18n";

type AuthMode = "signin" | "signup";
type AuthLoaderArgs = { location: ParsedLocation; serverContext?: AuthRequestContext };

async function loadAuthPage(mode: AuthMode, { location, serverContext }: AuthLoaderArgs) {
  // A client-side navigation from the static SPA needs a document from the auth server.
  if (!serverContext) throw redirect({ href: location.href, reloadDocument: true });
  const { providers, languages } = serverContext;
  const locale = getLocale(location.searchStr, languages);
  const messages = await pageMessages(mode, locale);
  return { mode, locale, messages, providers, search: location.searchStr };
}

export function authRoute(mode: AuthMode) {
  return {
    ssr: true,
    staleTime: Infinity,
    loaderDeps: ({ search }: { search: Record<string, unknown> }) => search,
    loader: (args: AuthLoaderArgs) => loadAuthPage(mode, args),
  } as const;
}
