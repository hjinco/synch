import { readFileSync, readdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-legacy";
import { expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url).href);

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(path)
      : /\.(ts|mjs)$/.test(entry.name) && !entry.name.endsWith(".test.ts")
        ? [path]
        : [];
  });
}

function imports(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const specifiers: string[] = [];
  function visit(node: ts.Node): void {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    }
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments[0] &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      specifiers.push(node.arguments[0].text);
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specifiers.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return specifiers;
}

const graph = new Map(
  sourceFiles(sourceRoot).map((file) => {
    const path = relative(sourceRoot, file).replaceAll("\\", "/");
    const dependencies = imports(file).map((specifier) =>
      specifier.startsWith(".")
        ? relative(sourceRoot, resolve(dirname(file), specifier)).replaceAll("\\", "/")
        : specifier,
    );
    return [path, dependencies] as const;
  }),
);

function isPolicy(path: string): boolean {
  return (
    /^server\/(modules|engine)\//.test(path) &&
    /\/(?:policies\/|(?:[\w-]+-)?policy\.ts$)/.test(path)
  );
}

it("recognizes policies at the engine root and inside modules", () => {
  expect(isPolicy("server/engine/policies/access.ts")).toBe(true);
  expect(isPolicy("server/engine/access-policy.ts")).toBe(true);
  expect(isPolicy("server/modules/plugin-version/policy.ts")).toBe(true);
  expect(isPolicy("server/modules/sharing/key-requests/policy.ts")).toBe(true);
  expect(isPolicy("server/modules/plugin-version/routes.ts")).toBe(false);
});

function isInfrastructure(dependency: string): boolean {
  const implementation =
    /^server\/(db|composition|(?:platform\/)?http|engine\/adapters)(\/|$)/.test(dependency);
  const framework =
    /^(node:|bun:|cloudflare:)|^(hono|drizzle-orm|better-auth|@better-auth|@hono|@cloudflare|@libsql|@polar-sh|bun|ws)(\/|$)/.test(
      dependency,
    );
  return implementation || framework;
}

it("keeps module policies independent of infrastructure through local helpers", () => {
  const violations: string[] = [];
  for (const root of graph.keys()) {
    if (!root.startsWith("server/modules/") || !isPolicy(root)) continue;
    const visited = new Set<string>();
    function visit(path: string, chain: string[]) {
      if (visited.has(path)) return;
      visited.add(path);
      for (const dependency of graph.get(path) ?? []) {
        if (isInfrastructure(dependency))
          violations.push([...chain, path, dependency].join(" -> "));
        const next = resolveSource(dependency);
        if (next) visit(next, [...chain, path]);
      }
    }
    visit(root, []);
  }
  expect(violations).toEqual([]);
});

function resolveSource(dependency: string) {
  return [dependency, dependency + ".ts", dependency + "/index.ts"].find((key) => graph.has(key));
}

it("keeps engine logic independent of frameworks and persistence", () => {
  const violations: string[] = [];
  for (const [path, dependencies] of graph) {
    const engineLogic =
      path.startsWith("server/engine/") &&
      !path.startsWith("server/engine/adapters/") &&
      !["server/engine/index.ts", "server/engine/create-vault-engine.ts"].includes(path);
    if (!engineLogic && !(path.startsWith("server/engine/") && isPolicy(path))) continue;
    for (const dependency of dependencies) {
      if (isInfrastructure(dependency)) violations.push(path + " -> " + dependency);
    }
  }
  expect(violations).toEqual([]);
});

it("keeps domain decisions closed over values and application code independent of adapters", () => {
  const domain = "server/engine/domain/";
  const application = "server/engine/application/";
  const violations: string[] = [];
  for (const [path, dependencies] of graph) {
    if (!path.startsWith(domain) && !path.startsWith(application)) continue;
    for (const dependency of dependencies) {
      if (dependency.startsWith(domain)) continue;
      if (path.startsWith(application) && dependency.startsWith(application)) continue;
      violations.push(path + " -> " + dependency);
    }
    const file = resolve(sourceRoot, path);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true,
    );
    function check(node: ts.Node): void {
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        const callee = node.expression.getText(source).replace(/^globalThis\./, "");
        const ambientCall =
          /^(Date\.now|performance\.now|Math\.random|crypto\.(randomUUID|getRandomValues)|console\.\w+|setTimeout|clearTimeout|setInterval|clearInterval|fetch)$/;
        if (ambientCall.test(callee) || (callee === "Date" && !node.arguments?.length)) {
          violations.push(path + " calls " + callee);
        }
      }
      ts.forEachChild(node, check);
    }
    check(source);
  }
  expect(violations).toEqual([]);
});

it("keeps engine imports directed inward and wire validation outside the engine", () => {
  const violations: string[] = [];
  for (const [path, dependencies] of graph) {
    if (!path.startsWith("server/engine/") || path === "server/engine/index.ts") continue;
    for (const dependency of dependencies) {
      const publicOrFactory = /^server\/engine(?:\/(?:index|create-vault-engine)(?:\.ts)?)?$/.test(
        dependency,
      );
      const wireSchema = /^zod(?:\/|$)/.test(dependency);
      const reverseEntryDependency =
        path.startsWith("server/engine/application/blobs/") &&
        dependency.startsWith("server/engine/application/entries/");
      if (publicOrFactory || wireSchema || reverseEntryDependency) {
        violations.push(path + " -> " + dependency);
      }
    }
  }
  expect(violations).toEqual([]);
});

it("keeps module dependencies acyclic", () => {
  const edges = new Map<string, Set<string>>();
  const moduleOf = (path: string) => path.match(/^server\/modules\/([^/]+)/)?.[1];
  for (const [path, dependencies] of graph) {
    const source = moduleOf(path);
    if (!source) continue;
    const targets = edges.get(source) ?? new Set<string>();
    for (const dependency of dependencies) {
      const target = moduleOf(dependency);
      if (target && source !== target) targets.add(target);
    }
    edges.set(source, targets);
  }
  expect(edges.size, "module dependency graph").toBeGreaterThan(0);
  const visited = new Set<string>();
  function visit(name: string, chain: string[]) {
    if (chain.includes(name)) throw new Error([...chain, name].join(" -> "));
    if (visited.has(name)) return;
    for (const target of edges.get(name) ?? []) visit(target, [...chain, name]);
    visited.add(name);
  }
  for (const name of edges.keys()) visit(name, []);
});

function violatesModuleBoundary(path: string, dependency: string): boolean {
  // Inside a module, import the defining file directly to avoid cycles through its public exports.
  const ownModule = path.match(/^(server\/modules\/[^/]+)\//)?.[1];
  if (ownModule && [ownModule, ownModule + "/index", ownModule + "/index.ts"].includes(dependency))
    return true;
  if (
    path.startsWith("server/engine/") &&
    /^server\/(modules|composition|(?:platform\/)?http)(\/|$)/.test(dependency)
  ) {
    return true;
  }
  if (/^server\/modules\/(billing\/managed|auth\/pages\/data)(?:\.ts)?$/.test(dependency))
    return false;
  if (path.startsWith("server/modules/") && dependency.startsWith("server/composition/"))
    return true;
  if (!path.startsWith("server/engine/") && dependency.startsWith("server/engine/")) {
    return !/^server\/engine\/index(?:\.ts)?$/.test(dependency);
  }
  const target = dependency.match(/^(server\/modules\/[^/]+)\/(.+)$/);
  return !!target && !path.startsWith(target[1] + "/") && !/^index(?:\.ts)?$/.test(target[2]);
}

it("restricts external callers to public entrypoints and prevents engine imports of HTTP code or modules", () => {
  const app = "server/http/app.ts";
  const engine = "server/engine/sync.ts";
  const redirect = "server/modules/redirect";
  expect(violatesModuleBoundary(app, redirect)).toBe(false);
  expect(violatesModuleBoundary(app, redirect + "/index")).toBe(false);
  expect(violatesModuleBoundary(app, redirect + "/routes")).toBe(true);
  expect(violatesModuleBoundary(redirect + "/index.ts", redirect + "/routes")).toBe(false);
  expect(violatesModuleBoundary(redirect + "/routes.ts", redirect)).toBe(true);
  expect(violatesModuleBoundary(redirect + "/routes.ts", redirect + "/index")).toBe(true);
  expect(violatesModuleBoundary(engine, redirect)).toBe(true);
  expect(violatesModuleBoundary(engine, "server/platform/http/authenticated-session")).toBe(true);
  expect(violatesModuleBoundary(engine, "server/platform/logging")).toBe(false);
});

it("uses public module entrypoints and keeps the engine independent", () => {
  const violations: string[] = [];
  for (const [path, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (violatesModuleBoundary(path, dependency)) violations.push(`${path} -> ${dependency}`);
    }
  }
  expect(violations).toEqual([]);
});

it("keeps deployment wiring at the target entrypoints", () => {
  const violations: string[] = [];
  for (const [path, dependencies] of graph) {
    for (const dependency of dependencies) {
      if (!dependency.startsWith("deploy/")) continue;
      if (
        path.startsWith("server/") ||
        (path.startsWith("deploy/config/") && !dependency.startsWith("deploy/config/")) ||
        (path.startsWith("deploy/runtimes/") &&
          !dependency.startsWith("deploy/config/") &&
          !dependency.startsWith(path.split("/").slice(0, 3).join("/") + "/")) ||
        (path.startsWith("deploy/editions/") && !dependency.startsWith("deploy/config/"))
      ) {
        violations.push(`${path} -> ${dependency}`);
      }
    }
  }
  expect(violations).toEqual([]);
});

it.each([
  [
    "cloudflare-community/worker",
    /^(deploy\/(editions\/managed|runtimes\/bun|targets\/(cloudflare-managed|bun-community))|@polar-sh\/|bun:|bun$|drizzle-orm\/bun-sqlite|@libsql\/)/,
  ],
  [
    "bun-community/main",
    /^(deploy\/(editions\/managed|runtimes\/cloudflare|targets\/cloudflare-)|@polar-sh\/|cloudflare:|drizzle-orm\/(d1|durable-sqlite))/,
  ],
  [
    "cloudflare-managed/worker",
    /^(deploy\/(editions\/community|runtimes\/bun|targets\/(cloudflare-community|bun-community))|bun:|bun$|drizzle-orm\/bun-sqlite|@libsql\/)/,
  ],
] as const)("isolates the dependencies of %s", (entry, forbidden) => {
  const visited = new Set<string>();
  function visit(file: string) {
    if (visited.has(file)) return;
    visited.add(file);
    for (const dependency of graph.get(file) ?? []) {
      expect(dependency, `${file} -> ${dependency}`).not.toMatch(forbidden);
      const target = resolveSource(dependency);
      if (target) visit(target);
    }
  }
  const root = `deploy/targets/${entry}.ts`;
  expect(graph.has(root)).toBe(true);
  visit(root);
});
