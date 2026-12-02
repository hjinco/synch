import { createFileRoute } from "@tanstack/react-router";
import { VaultsRoute } from "../pages/vaults";
import { localizedRoute } from "../lib/page-loader";

export const Route = createFileRoute("/vaults")({
  ...localizedRoute("vaults", "title"),
  component: Page,
});

function Page() {
  const props = Route.useLoaderData();
  return <VaultsRoute organizationId={null} {...props} />;
}
