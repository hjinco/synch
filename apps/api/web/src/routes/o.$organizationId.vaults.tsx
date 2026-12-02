import { createFileRoute } from "@tanstack/react-router";
import { VaultsRoute } from "../pages/vaults";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/o/$organizationId/vaults")({
  ...localizedRoute("vaults", "title"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  const { organizationId } = Route.useParams();
  return <VaultsRoute organizationId={organizationId} {...props} />;
}
