import { createFileRoute } from "@tanstack/react-router";
import { OrganizationsPage } from "../pages/organizations";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/organizations")({
  ...localizedRoute("organizations", "title"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  return <OrganizationsPage key={props.locale} {...props} />;
}
