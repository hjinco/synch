import { createFileRoute, useLocation } from "@tanstack/react-router";
import { DevicePage } from "../pages/device";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/device")({
  ...localizedRoute("device", "pageTitle"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  const { searchStr } = useLocation();
  return <DevicePage key={searchStr} {...props} />;
}
