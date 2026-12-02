import {
  useMatches,
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
} from "@tanstack/react-router";
import { bodyClassName, FluidRoot } from "../components/fluid-root";
import stylesheet from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "Synch" },
    ],
    links: [
      { rel: "stylesheet", href: stylesheet },
      { rel: "icon", href: "/favicon.ico" },
    ],
  }),
  component: Document,
});

function Document() {
  const locale = useMatches({ select: (matches) => matches.at(-1)?.loaderData?.locale ?? "en" });
  return (
    <html lang={locale} className="dark">
      <head>
        <HeadContent />
      </head>
      <body className={bodyClassName()}>
        <FluidRoot>
          <Outlet />
        </FluidRoot>
        <Scripts />
      </body>
    </html>
  );
}
