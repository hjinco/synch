import { rootRouteId } from "@tanstack/react-router";
import {
  createServerEntry,
  createStartHandler,
  defaultStreamHandler,
} from "@tanstack/react-start/server";
import { renderToString } from "react-dom/server";
import { AuthDocument, authDocumentSchema } from "./pages/auth-document";

export default createServerEntry({
  fetch: createStartHandler((ctx) => {
    const { router, responseHeaders } = ctx;
    const leaf = router.state.matches.at(-1);
    if (leaf?.status !== "success" || (leaf.routeId !== "/signin" && leaf.routeId !== "/signup")) {
      return defaultStreamHandler(ctx);
    }

    // Auth pages use the same client entry but carry their public loader data as
    // an HTML attribute. Hydration needs no per-request executable script.
    const scripts = router.ssr?.manifest?.routes[rootRouteId]?.scripts;
    const clientScript = scripts?.find(({ attrs }) => attrs?.type === "module" && attrs.src)?.attrs
      ?.src;
    const props = authDocumentSchema.parse({ page: leaf.loaderData, clientScript });
    return new Response("<!DOCTYPE html>" + renderToString(<AuthDocument {...props} />), {
      headers: responseHeaders,
    });
  }),
});
