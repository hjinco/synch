import { globSync, readFileSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

const src = resolve(dirname(fileURLToPath(import.meta.url)), "../../sync-runtime/src");
const apps = resolve(src, "../../../apps");
const client = resolve(src, "../../sync-client/src");
const transport = resolve(src, "../../sync-transport/src");
const roots = [src, client, transport];
interface PackageManifest {
  name: string;
  exports: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

const declaredDependencies = new Map<string, string[]>();
const entries = new Map<string, string>();
for (const root of roots) {
  const manifest: PackageManifest = JSON.parse(
    readFileSync(resolve(root, "../package.json"), "utf8"),
  );
  declaredDependencies.set(manifest.name, Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  }));
  for (const [key, path] of Object.entries(manifest.exports)) {
    entries.set(manifest.name + key.slice(1), resolve(root, "..", path));
  }
}

it("keeps the client and runtime independent and the transport below both", () => {
  const clientName = "@synch/sync-client";
  const runtimeName = "@synch/sync-runtime";
  expect(declaredDependencies.get(clientName)).not.toContain(runtimeName);
  expect(declaredDependencies.get(runtimeName)).not.toContain(clientName);
  expect(declaredDependencies.get("@synch/sync-transport")).not.toContain(clientName);
  expect(declaredDependencies.get("@synch/sync-transport")).not.toContain(runtimeName);
});

const publicFiles = new Set(entries.values());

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

function packageGraph(root: string) {
  const graph = new Map<string, Dependency[]>();
  for (const file of globSync("**/*.ts", { cwd: root })) {
    const path = file.split(sep).join("/");
    if (testOnly(path)) continue;
    const absolute = resolve(root, file);
    const deps = dependencies(absolute, readFileSync(absolute, "utf8"));
    graph.set(path, deps.map((dep) => {
      const resolved = target(absolute, dep.name);
      if (!resolved || !resolved.startsWith(root + sep)) return dep;
      return { ...dep, name: relative(root, resolved).split(sep).join("/") };
    }));
  }
  return graph;
}

const runtimeGraph = packageGraph(src);
const clientGraph = packageGraph(client);
const transportImports = ["@synch/sync-transport/access", "@synch/sync-transport/http", "@synch/sync-transport/platform"];
const packages = [
  {
    name: "sync-transport",
    root: transport,
    graph: packageGraph(transport),
    allowed: new Set<string>(),
    policies: [],
  },
  {
    name: "sync-client",
    root: client,
    graph: clientGraph,
    allowed: new Set(transportImports),
    policies: ["auth/session.ts"],
  },
  {
    name: "sync-runtime",
    root: src,
    graph: runtimeGraph,
    policies: [
      ...Array.from(runtimeGraph.keys()).filter((path) => path.startsWith("rules/")),
      "push/preparation/batches.ts",
    ],
    allowed: new Set([
      "@synch/sync-engine",
      "@synch/sync-engine/rules",
      ...transportImports,
    ]),
  },
];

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

it.each(packages)("keeps $name files and feature modules acyclic, including type imports", ({ graph }) => {
  const files = new Map<string, Set<string>>();
  const modules = new Map<string, Set<string>>();
  for (const [path, deps] of graph) {
    files.set(path, new Set(deps.map((dep) => dep.name)));
    const owner = path.split("/")[0];
    const imports = modules.get(owner) ?? new Set<string>();
    for (const dep of deps) {
      const other = dep.name.split("/")[0];
      if (other !== owner) imports.add(other);
    }
    modules.set(owner, imports);
  }
  checkCycles(files);
  checkCycles(modules);
});

it.each(packages)("enforces package and feature boundaries in $name", ({ root, graph, allowed }) => {
  const violations: string[] = [];
  for (const [path, deps] of graph) {
    for (const { name } of deps) {
      const external = !graph.has(name) && !allowed.has(name) && !/^@synch\/vault-crypto(\/|$)/.test(name);
      const facade = path.includes("/") && !name.includes("/") && publicFiles.has(resolve(root, name));
      const wiring =
        path.includes("/") && !path.startsWith("runtime/") && name.startsWith("runtime/");
      const pull = path.startsWith("recovery/") && name.startsWith("pull/");
      if (external || facade || wiring || pull) violations.push(path + " -> " + name);
    }
  }
  expect(violations).toEqual([]);
});

it("selects the engine implementation only when composing the runtime", () => {
  for (const [path, deps] of runtimeGraph) {
    if (path === "runtime/composition.ts") continue;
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

it.each(packages)("keeps $name policies independent of runtime implementations", ({ graph, policies }) => {
  // Every value dependency must itself be a policy. Types may describe inputs from any module.
  for (const path of policies) {
    expect(graph.has(path), path).toBe(true);
    expect(
      graph.get(path)?.filter((dep) => !dep.typeOnly && dep.name !== "@synch/sync-engine" && !policies.includes(dep.name)),
      path,
    ).toEqual([]);
  }
});

it("limits hosts to exported entry points and reserves testing exports for tests", () => {
  const violations: string[] = [];
  const files = globSync(["*/{src,test,web/src}/**/*.{ts,tsx}"], { cwd: apps });
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const absolute = resolve(apps, file);
    const source = readFileSync(absolute, "utf8");
    if (!/sync-(client|runtime|transport)/.test(source)) continue;
    for (const { name } of dependencies(absolute, source)) {
      const resolved = target(absolute, name);
      const packageImport = /^@synch\/sync-(client|runtime|transport)(\/|$)/.test(name);
      if (!packageImport && !roots.some(root => resolved?.startsWith(root + sep))) continue;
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
