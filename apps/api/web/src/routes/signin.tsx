import { createFileRoute, useLocation } from "@tanstack/react-router";
import { AuthPage } from "../pages/auth";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/signin")({
  ...localizedRoute("signin", "submit"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  const { searchStr } = useLocation();
  return <AuthPage key={searchStr} {...props} mode="signin" />;
}
