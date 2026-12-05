import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const src = fileURLToPath(new URL("./", import.meta.url));
const apps = resolve(src, "../../../apps");
const manifest: { name: string; exports: Record<string, string> } = JSON.parse(
  readFileSync(resolve(src, "../package.json"), "utf8"),
);
const entries = new Map(
  Object.entries(manifest.exports).map(([key, path]) => [
    manifest.name + key.slice(1),
    resolve(src, "..", path),
  ]),
);

function localPath(file: string) {
  return relative(src, file).split(sep).join("/");
}

function testOnly(path: string) {
  return /(^|\/)(__tests__|test-support|test)\/|\.test\.tsx?$|^testing\.ts$/.test(path);
}

interface Dependency {
  name: string;
  typeOnly: boolean;
}

function dependencies(file: string, source: string) {
  const result: Dependency[] = [];
  const add = (node: ts.Node | undefined, typeOnly = false) => {
    if (node && ts.isStringLiteralLike(node)) result.push({ name: node.text, typeOnly });
  };
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      add(
        node.moduleSpecifier,
        clause?.isTypeOnly ||
          Boolean(
            !clause?.name &&
            bindings &&
            ts.isNamedImports(bindings) &&
            bindings.elements.length &&
            bindings.elements.every((item) => item.isTypeOnly),
          ),
      );
    } else if (ts.isExportDeclaration(node)) {
      const bindings = node.exportClause;
      add(
        node.moduleSpecifier,
        node.isTypeOnly ||
          Boolean(
            bindings &&
            ts.isNamedExports(bindings) &&
            bindings.elements.length &&
            bindings.elements.every((item) => item.isTypeOnly),
          ),
      );
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(file, source, ts.ScriptTarget.Latest));
  return result;
}

function target(file: string, name: string) {
  if (!name.startsWith(".")) return entries.get(name);
  return resolve(dirname(file), name.replace(/\.[jt]s$/, "") + ".ts");
}

const graph = new Map<string, Dependency[]>();
for (const file of globSync("**/*.ts", { cwd: src })) {
  const path = localPath(resolve(src, file));
  if (testOnly(path)) continue;
  const absolute = resolve(src, file);
  graph.set(
    path,
    dependencies(file, readFileSync(absolute, "utf8")).map((dep) => {
      const resolved = target(absolute, dep.name);
      return { ...dep, name: resolved ? localPath(resolved) : dep.name };
    }),
  );
}

function checkCycles(edges: Map<string, Set<string>>) {
  const done = new Set<string>();
  function visit(path: string, parents: string[]) {
    if (done.has(path)) return;
    if (parents.includes(path)) throw new Error([...parents, path].join(" -> "));
    for (const dep of edges.get(path) ?? []) visit(dep, [...parents, path]);
    done.add(path);
  }
  for (const path of edges.keys()) visit(path, []);
}

function moduleName(path: string) {
  return path
    .split("/")
    .slice(0, path.startsWith("sync/") ? 2 : 1)
    .join("/");
}

it("keeps files and feature modules acyclic, including type imports", () => {
  const files = new Map<string, Set<string>>();
  const modules = new Map<string, Set<string>>();
  for (const [path, deps] of graph) {
    files.set(path, new Set(deps.map((dep) => dep.name)));
    const owner = moduleName(path);
    const imports = modules.get(owner) ?? new Set<string>();
    for (const dep of deps) {
      const other = moduleName(dep.name);
      if (other !== owner) imports.add(other);
    }
    modules.set(owner, imports);
  }
  checkCycles(files);
  checkCycles(modules);
});

it("keeps host code, tests, public facades and runtime wiring outside feature modules", () => {
  const violations: string[] = [];
  for (const [path, deps] of graph) {
    for (const { name } of deps) {
      const external = !graph.has(name) && !["@synch/sync-engine", "@synch/sync-engine/rules"].includes(name) && !/^@synch\/vault-crypto(\/|$)/.test(name);
      const facade = path.includes("/") && !name.includes("/");
      const wiring =
        path.includes("/") && !path.startsWith("sync/runtime/") && name.startsWith("sync/runtime/");
      const pull = path.startsWith("sync/recovery/") && name.startsWith("sync/pull/");
      if (external || facade || wiring || pull) violations.push(path + " -> " + name);
    }
  }
  expect(violations).toEqual([]);
});

it("selects the engine implementation only when composing the runtime", () => {
  for (const [path, deps] of graph) {
    if (path === "sync/runtime/composition.ts") continue;
    expect(deps.filter(dep => dep.name === "@synch/sync-engine" && !dep.typeOnly), path).toEqual([]);
  }
});

it("keeps the engine self-contained, including type imports", () => {
  const engine = resolve(src, "../../sync-engine/src");
  const files = globSync("**/*.ts", { cwd: engine }).filter(path => !testOnly(path) && !path.startsWith("testing/"));
  expect(files).toContain("index.ts");
  const sources = new Set(files.map(path => resolve(engine, path)));
  const edges = new Map<string, Set<string>>();
  for (const file of sources) {
    const imports = new Set<string>();
    for (const { name } of dependencies(file, readFileSync(file, "utf8"))) {
      const dependency = target(file, name);
      if (!dependency || !sources.has(dependency)) throw new Error(file + " -> " + name);
      if (file.startsWith(resolve(engine, "contracts") + sep) &&
          !dependency.startsWith(resolve(engine, "contracts") + sep)) {
        throw new Error("Engine contracts must be independent of implementations: " + name);
      }
      imports.add(dependency);
    }
    edges.set(file, imports);
  }
  checkCycles(edges);
});

it("keeps client policies independent of runtime implementations", () => {
  // Every value dependency must itself be a policy. Types may describe inputs from any module.
  const policies = new Set([
    ...Array.from(graph.keys()).filter((path) => path.startsWith("sync/rules/")),
    "auth/session.ts",
    "sync/push/preparation/batches.ts",
  ]);
  for (const path of policies) {
    expect(graph.has(path), path).toBe(true);
    expect(
      graph.get(path)?.filter((dep) => !dep.typeOnly && dep.name !== "@synch/sync-engine" && !policies.has(dep.name)),
      path,
    ).toEqual([]);
  }
});

it("limits hosts to exported entry points and reserves testing exports for tests", () => {
  const violations: string[] = [];
  const publicFiles = new Set(entries.values());
  const files = globSync(["*/{src,test,web/src}/**/*.{ts,tsx}"], { cwd: apps });
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const absolute = resolve(apps, file);
    const source = readFileSync(absolute, "utf8");
    if (!source.includes("sync-client")) continue;
    for (const { name } of dependencies(absolute, source)) {
      const resolved = target(absolute, name);
      const packageImport = name === manifest.name || name.startsWith(manifest.name + "/");
      if (!packageImport && !resolved?.startsWith(src)) continue;
      if (
        !resolved ||
        !publicFiles.has(resolved) ||
        (testOnly(localPath(resolved)) && !testOnly(localPath(absolute)))
      ) {
        violations.push(file + " -> " + name);
      }
    }
  }
  expect(violations).toEqual([]);
});
