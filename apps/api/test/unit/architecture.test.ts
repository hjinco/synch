import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url).href);

function sourceFiles(directory: string): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = resolve(directory, entry.name);
		return entry.isDirectory() ? sourceFiles(path)
			: /\.(ts|mjs)$/.test(entry.name) && !entry.name.endsWith(".test.ts") ? [path] : [];
	});
}

function imports(file: string): string[] {
	const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
	const specifiers: string[] = [];
	function visit(node: ts.Node): void {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
			specifiers.push(node.moduleSpecifier.text);
		}
		if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
			specifiers.push(node.arguments[0].text);
		}
		if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) &&
			ts.isStringLiteral(node.argument.literal)) {
			specifiers.push(node.argument.literal.text);
		}
		ts.forEachChild(node, visit);
	}
	visit(source);
	return specifiers;
}

const graph = new Map(sourceFiles(sourceRoot).map((file) => {
	const path = relative(sourceRoot, file).replaceAll("\\", "/");
	const dependencies = imports(file).map((specifier) => specifier.startsWith(".")
		? relative(sourceRoot, resolve(dirname(file), specifier)).replaceAll("\\", "/")
		: specifier);
	return [path, dependencies] as const;
}));

it("keeps application and domain code independent of transport, persistence and runtime adapters", () => {
	const violations: string[] = [];
	for (const [path, dependencies] of graph) {
		if (!/^server\/features\/[^/]+\/(application|domain)\//.test(path)) continue;
		for (const dependency of dependencies) {
			const implementation = /(^|\/)(adapters|db|composition|deploy)(\/|$)/.test(dependency);
			const http = /^server\/(platform\/)?http\//.test(dependency);
			const authAdapter = /^server\/features\/auth\/(?!policies\/)/.test(dependency);
			const framework = /^(node:|cloudflare:)|^(hono|drizzle-orm|better-auth|@better-auth|@hono|@cloudflare|@libsql|@polar-sh|better-sqlite3|ws)(\/|$)/.test(dependency);
			if (implementation || http || authAdapter || framework) violations.push(`${path} -> ${dependency}`);
		}
	}
	expect(violations).toEqual([]);
});

it("keeps deployment wiring at the target entrypoints", () => {
	const violations: string[] = [];
	for (const [path, dependencies] of graph) {
		for (const dependency of dependencies) {
			if (!dependency.startsWith("deploy/")) continue;
			if (path.startsWith("server/") ||
				(path.startsWith("deploy/config/") && !dependency.startsWith("deploy/config/")) ||
				(path.startsWith("deploy/runtimes/") && !dependency.startsWith("deploy/config/") &&
					!dependency.startsWith(path.split("/").slice(0, 3).join("/") + "/")) ||
				(path.startsWith("deploy/editions/") && !dependency.startsWith("deploy/config/"))) {
				violations.push(`${path} -> ${dependency}`);
			}
		}
	}
	expect(violations).toEqual([]);
});

it.each([
	["cloudflare-community/worker", /^(deploy\/(editions\/managed|runtimes\/node|targets\/(cloudflare-managed|node-community))|@polar-sh\/|better-sqlite3|@libsql\/)/],
	["node-community/main", /^(deploy\/(editions\/managed|runtimes\/cloudflare|targets\/cloudflare-)|@polar-sh\/|cloudflare:|drizzle-orm\/(d1|durable-sqlite))/],
	["cloudflare-managed/worker", /^(deploy\/(editions\/community|runtimes\/node|targets\/(cloudflare-community|node-community))|better-sqlite3|@libsql\/)/],
] as const)("isolates the dependencies of %s", (entry, forbidden) => {
	const visited = new Set<string>();
	function visit(file: string) {
		if (visited.has(file)) return;
		visited.add(file);
		for (const dependency of graph.get(file) ?? []) {
			expect(dependency, `${file} -> ${dependency}`).not.toMatch(forbidden);
			const target = [dependency, dependency + ".ts", dependency + "/index.ts"].find((key) => graph.has(key));
			if (target) visit(target);
		}
	}
	const root = `deploy/targets/${entry}.ts`;
	expect(graph.has(root)).toBe(true);
	visit(root);
});
