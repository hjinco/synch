import type { OidcEnvInput } from "../../server/features/auth/policies/oidc";

export type OidcBindings = {
	OIDC_DISCOVERY_URL?: string;
	OIDC_CLIENT_ID?: string;
	OIDC_CLIENT_SECRET?: string;
	OIDC_PROVIDER_NAME?: string;
	OIDC_SCOPES?: string;
	OIDC_ACCOUNT_ISSUER?: string;
};

export function readOidcBindings(env: OidcBindings): OidcEnvInput {
	return {
		discoveryUrl: env.OIDC_DISCOVERY_URL,
		clientId: env.OIDC_CLIENT_ID,
		clientSecret: env.OIDC_CLIENT_SECRET,
		displayName: env.OIDC_PROVIDER_NAME,
		scopes: env.OIDC_SCOPES,
		accountIssuer: env.OIDC_ACCOUNT_ISSUER,
	};
}
