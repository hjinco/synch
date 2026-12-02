import { getLocale, translator, type MessageKey, type Page } from "./i18n";

// Account data is fetched by the pages. Only a language change invalidates the catalog.
export function localizedRoute<P extends Page>(page: P, titleKey: MessageKey<P>) {
  return {
    ssr: false,
    staleTime: Infinity,
    loaderDeps: ({ search }: { search: Record<string, unknown> }) => ({
      lang: typeof search.lang === "string" ? search.lang : undefined,
    }),
    loader: async ({ location }: { location: { searchStr: string } }) => {
      const locale = getLocale(location.searchStr);
      const t = await translator(page, locale);
      return { locale, t, title: `${t(titleKey)} · Synch` };
    },
    head: ({ loaderData }: { loaderData?: { title: string } }) => ({
      meta: [{ title: loaderData?.title }],
    }),
  } as const;
}
