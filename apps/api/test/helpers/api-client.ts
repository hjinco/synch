import { expect } from "bun:test";
import { z } from "zod";

export const DEFAULT_VAULT_WRAPPER = {
	kind: "password" as const,
	envelope: {
		version: 1,
		keyVersion: 1,
		kdf: {
			name: "argon2id",
			memoryKiB: 65_536,
			iterations: 3,
			parallelism: 1,
			salt: "MDEyMzQ1Njc4OWFiY2RlZg==",
		},
		wrap: {
			algorithm: "aes-256-gcm",
			nonce: "AAECAwQFBgcICQoL",
			ciphertext:
				"c3luY2h2YXVsdC13cmFwcGVkLXZhdWx0LWtleS12MS10ZXN0LWNpcGhlcnRleHQh",
		},
	},
};

export function uniqueId(prefix: string): string {
	return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
}

export function cookieHeader(response: Response): string {
	return response.headers.getSetCookie().map(pair => pair.split(";")[0]).join("; ");
}

export type TestAccount = {
	email: string;
	password: string;
	name: string;
};

export type AccountFixture = Omit<TestAccount, "name"> & {
	sessionCookie: string;
	userId: string;
};

export function createApiRequest(
	baseUrl: string | undefined,
	send: (request: Request) => Promise<Response>,
) {
	return (path: string, init: RequestInit = {}) => {
		const url = new URL(path, baseUrl);
		const headers = new Headers(init.headers);
		if (!headers.has("origin")) headers.set("origin", url.origin);
		if (!headers.has("referer")) headers.set("referer", `${url.origin}/`);
		return send(new Request(url.toString(), { ...init, headers }));
	};
}

export function postJson(body: unknown, headers: Record<string, string> = {}): RequestInit {
	return {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body: JSON.stringify(body),
	};
}

export async function expectStatus(pending: Promise<Response>, status: number) {
	const response = await pending;
	expect(response.status).toBe(status);
	return response;
}

export async function readJson<T = unknown>(pending: Promise<Response>, status = 200) {
	const response = await expectStatus(pending, status);
	return response.json<T>();
}

const userResponse = z.object({ user: z.object({ id: z.string().min(1) }) });
const vaultResponse = z.object({
	vault: z.object({ id: z.string().min(1), organizationId: z.string().min(1), name: z.string() }),
});
const tokenResponse = z.object({
	token: z.string().min(1),
	vaultId: z.string(),
	localVaultId: z.string(),
	expiresAt: z.number(),
	syncFormatVersion: z.literal(2),
});

export type TestApi = ReturnType<typeof createTestApiClient>;

export function createTestApiClient(request: ReturnType<typeof createApiRequest>) {
	function asUser({ sessionCookie: cookie }: Pick<AccountFixture, "sessionCookie">) {
		const headers = { cookie };
		return {
			get: (path: string) => request(path, { headers }),
			post: (path: string, body?: unknown) => request(path, postJson(body, headers)),
			patch: (path: string, body: unknown) => request(path, { ...postJson(body, headers), method: "PATCH" }),
			delete: (path: string, body?: unknown) => request(path, {
				...(body === undefined ? { headers } : postJson(body, headers)),
				method: "DELETE",
			}),
		};
	}

	return {
		asUser,

		signUpAccount: async (account: TestAccount): Promise<AccountFixture> => {
			const signUp = await request("/v1/auth/sign-up/email", postJson(account));
			expect(signUp.status, "sign-up").toBe(200);
			const sessionCookie = cookieHeader(signUp);
			expect(sessionCookie, "sign-up session cookie").toContain("better-auth.session_token=");
			const { user } = userResponse.parse(await signUp.json());
			return { email: account.email, password: account.password, sessionCookie, userId: user.id };
		},

		createVault: async (account: AccountFixture, name = uniqueId("vault")) => {
			const response = await asUser(account).post("/v1/vaults", { name, initialWrapper: DEFAULT_VAULT_WRAPPER });
			expect(response.status, "create-vault").toBe(201);
			const { vault } = vaultResponse.parse(await response.json());
			expect(vault.name).toBe(name.trim());
			return { ...account, vaultId: vault.id, organizationId: vault.organizationId, vaultName: vault.name };
		},

		issueSyncToken: async (sessionCookie: string, vaultId: string, localVaultId: string) => {
			const response = await asUser({ sessionCookie }).post("/v1/sync/token", { vaultId, localVaultId });
			expect(response.status, "issue-sync-token").toBe(200);
			const issued = tokenResponse.parse(await response.json());
			expect(issued.vaultId).toBe(vaultId.trim());
			expect(issued.localVaultId).toBe(localVaultId.trim());
			return issued;
		},
	};
}
