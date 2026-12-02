// Both hosts serve the SPA shell only for known browser routes.
export const isOrganizationVaultsPath = (/** @type {string} */ path) =>
  /^\/o\/[^/]+\/vaults\/?$/.test(path);

export const publicUiPaths = [
  "/signin", "/signup", "/device", "/vaults", "/organizations", "/invitations", "/o/:organizationId/vaults",
];
