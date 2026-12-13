import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { parse } from "jsonc-parser";
import { expect, it } from "vitest";

function readConfig(path: string) {
	const url = new URL(path, import.meta.url);
	const config = parse(readFileSync(url, "utf8"), [], { allowTrailingComma: true });
	return { url, config };
}

it("runs the managed Worker with local resources and no deployment secrets", () => {
	const deployment = readConfig("../../wrangler.jsonc");
	const managed = deployment.config.env.managed;
	const { url, config } = readConfig("../wrangler.jsonc");

	expect(config.secrets).toBeUndefined();
	expect(new URL(config.main, url).href).toBe(new URL(managed.main, deployment.url).href);
	for (const key of ["compatibility_date", "compatibility_flags", "rules", "migrations"]) {
		expect(config[key], key).toEqual(deployment.config[key]);
	}
	expect(config.durable_objects).toEqual(managed.durable_objects);
	expect(config.send_email).toEqual(managed.send_email);
	expect(config.vars.SYNC_TOKEN_TTL_SECONDS).toBe(managed.vars.SYNC_TOKEN_TTL_SECONDS);

	const bindings = (resources: { binding: string }[]) => resources.map(({ binding }) => binding).sort();
	expect(bindings(config.d1_databases)).toEqual(bindings(managed.d1_databases));
	expect(bindings(config.r2_buckets)).toEqual(bindings(managed.r2_buckets));
	expect(bindings(config.queues.producers)).toEqual(bindings(managed.queues.producers));
});
