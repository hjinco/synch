import * as z from "zod/mini";
import { authProvidersSchema } from "../../../src/server/modules/auth/pages/data";
import { bodyClassName, FluidRoot } from "../components/fluid-root";
import { pageTranslator } from "../lib/i18n";
import stylesheet from "../styles.css?url";
import { AuthPage } from "./auth";

export const authDocumentSchema = z.object({
  page: z.object({
    mode: z.enum(["signin", "signup"]),
    locale: z.string(),
    messages: z.record(z.string(), z.string()),
    providers: authProvidersSchema,
    search: z.string(),
  }),
  clientScript: z.string(),
});

export function AuthDocument(props: z.infer<typeof authDocumentSchema>) {
  const { page, clientScript } = props;
  const t = pageTranslator(page.mode, page.messages);
  return (
    <html lang={page.locale} className="dark" data-auth={JSON.stringify(props)}>
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{t("submit")} · Synch</title>
        <link rel="stylesheet" href={stylesheet} />
        <link rel="icon" href="/favicon.ico" />
      </head>
      <body className={bodyClassName("default")}>
        <FluidRoot size="default">
          <AuthPage {...page} t={t} />
        </FluidRoot>
        <script type="module" src={clientScript} />
      </body>
    </html>
  );
}
