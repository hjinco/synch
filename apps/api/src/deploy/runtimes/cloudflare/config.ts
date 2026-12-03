import { recordOidcDiagnostic, shouldEmitOidcDiagnostic } from "../../../server/features/auth/oidc-diagnostics";
import {
	MissingOidcVariablesError,
	parseOidcProviderConfig,
	type OidcProviderConfig,
} from "../../../server/features/auth/policies/oidc";
import { requiresSignUpAllowlist } from "../../../server/features/auth/policies/sign-up-allowlist";
import { resolveOriginBinding, resolveUrlBinding } from "../../config/env";
import { readOidcBindings, type OidcBindings } from "../../config/oidc";

export type CloudflareRuntimeEnv = Pick<Env,
	"DB" | "SYNC_BLOBS" | "SYNC_COORDINATOR" | "SYNC_TOKEN_SECRET" | "SYNC_TOKEN_TTL_SECONDS"
> & OidcBindings & {
	BETTER_AUTH_URL?: string;
	AUTH_ALLOWED_EMAILS?: string;
	GOOGLE_CLIENT_ID?: string;
	GOOGLE_CLIENT_SECRET?: string;
	GITHUB_CLIENT_ID?: string;
	GITHUB_CLIENT_SECRET?: string;
	EMAIL?: SendEmail;
	AUTH_EMAIL_FROM?: string;
	DEV_MODE?: boolean | string;
	WWW_BASE_URL?: string;
	AUTH_EMAIL_PASSWORD?: string;
};

export type CloudflareHttpConfig = {
	authBaseUrl: string;
	publicOrigin: string;
	corsOrigin: string;
	devMode: boolean;
	emailAndPassword: "enabled" | "disabled";
	oidc?: OidcProviderConfig;
};

export function parseCloudflareHttpConfig(
	env: CloudflareRuntimeEnv,
	request: Request,
	signUpAccess: Parameters<typeof requiresSignUpAllowlist>[0],
): CloudflareHttpConfig {
	const requestOrigin = new URL(request.url).origin;
	const authBaseUrl = resolveUrlBinding("BETTER_AUTH_URL", env.BETTER_AUTH_URL, requestOrigin);
	const publicOrigin = new URL(authBaseUrl).origin;
	const devMode = parseBooleanBinding("DEV_MODE", env.DEV_MODE, false);
	const corsOrigin = devMode
		? "http://localhost:4321"
		: resolveOriginBinding("WWW_BASE_URL", env.WWW_BASE_URL, "http://localhost:4321");
	const emailAndPassword = parseEmailAndPasswordBinding(env.AUTH_EMAIL_PASSWORD);

	// Workers validate bindings per request. Report a partial OIDC configuration once per outage.
	const oidc = parseOidcProviderConfigWithDiagnostic(readOidcBindings(env));

	if (
		requiresSignUpAllowlist(signUpAccess, emailAndPassword) &&
		!env.AUTH_ALLOWED_EMAILS?.trim()
	) {
		throw new Error(
			"AUTH_ALLOWED_EMAILS is required when password sign-up requires an allowlist",
		);
	}

	return {
		authBaseUrl,
		publicOrigin,
		corsOrigin,
		devMode,
		emailAndPassword,
		oidc,
	};
}

/**
 * Wraps `parseOidcProviderConfig` so a partial OIDC binding set is still
 * reported through the bounded diagnostic channel before propagating --
 * `MissingOidcVariablesError` itself is deliberately left to propagate
 * unchanged (see the call site) so the request still fails the same way it
 * always has.
 */
function parseOidcProviderConfigWithDiagnostic(
	input: Parameters<typeof parseOidcProviderConfig>[0],
): OidcProviderConfig | undefined {
	try {
		return parseOidcProviderConfig(input);
	} catch (error) {
		if (error instanceof MissingOidcVariablesError) {
			const key = `partial-oidc-config:${error.missing.join(",")}`;
			if (shouldEmitOidcDiagnostic(key)) {
				recordOidcDiagnostic(key, { missing: error.missing });
			}
		}
		throw error;
	}
}

function parseEmailAndPasswordBinding(value: string | undefined): "enabled" | "disabled" {
	if (value === undefined || value.trim() === "") {
		return "enabled";
	}
	if (value === "enabled" || value === "disabled") {
		return value;
	}

	throw new Error(`AUTH_EMAIL_PASSWORD must be "enabled" or "disabled"`);
}

export function parseBooleanBinding(
	name: string,
	value: boolean | string | undefined,
	fallback: boolean,
): boolean {
	if (typeof value === "boolean") {
		return value;
	}
	if (value === undefined || value.trim() === "") {
		return fallback;
	}
	if (value === "true" || value === "1") {
		return true;
	}
	if (value === "false" || value === "0") {
		return false;
	}

	throw new Error(`${name} must be a boolean`);
}
