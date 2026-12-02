import { createFileRoute, useLocation } from "@tanstack/react-router";
import { InvitationsPage } from "../pages/invitations";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/invitations")({
  ...localizedRoute("invitations", "title"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  const { searchStr } = useLocation();
  return <InvitationsPage key={searchStr} {...props} />;
}
