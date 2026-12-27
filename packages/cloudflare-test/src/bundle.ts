import { SourceMap } from "node:module";
import { join } from "node:path";

export async function bundle(file: string, main: string, classes: string[]) {
  const entry = `
    import * as app from ${JSON.stringify(main)};
    import { dispatchInDurableObject } from "./worker";
    import { createRunner } from "./entrypoint";
    export default app.default;
    export const Runner = createRunner(() => import(${JSON.stringify(file)}));
    ${classes.map(name => `
      export class ${name} extends app.${name} {
        runTestCallback(id) { return dispatchInDurableObject(id, this, this.ctx); }
      }
    `).join("\n")}
  `;
  const { outputs } = await Bun.build({
    entrypoints: ["synch:worker"],
    target: "node",
    // Bun emits createRequire(import.meta.url) for CommonJS dependencies.
    // workerd can leave import.meta.url unset.
    banner: 'import.meta.url ??= "file:///worker.mjs";',
    format: "esm",
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "workerd:*"],
    loader: { ".sql": "text", ".html": "text" },
    sourcemap: "external",
    plugins: [{
      name: "worker-entry",
      setup(builder) {
        builder.onResolve({ filter: /^synch:worker$/ }, () => ({ namespace: "synch", path: "worker" }));
        builder.onLoad({ filter: /^worker$/, namespace: "synch" }, () => ({
          contents: entry, loader: "js", resolveDir: import.meta.dirname,
        }));
        builder.onResolve({ filter: /^bun:test$/ }, () => ({ path: join(import.meta.dirname, "suite.ts") }));
      },
    }],
  });
  const entrypoint = outputs.find(output => output.kind === "entry-point")!;
  const script = await entrypoint.text();
  const map = entrypoint.sourcemap!;
  let sourceMap: SourceMap | undefined;
  async function remap(stack: string) {
    sourceMap ??= new SourceMap(JSON.parse(await map.text()));
    return stack.replace(/file:\/\/[^\n]*?\/worker\.mjs:(\d+):(\d+)/g, (frame, line, column) => {
      const entry = sourceMap!.findEntry(Number(line) - 1, Number(column) - 1);
      if (!("originalSource" in entry)) return frame;
      return `${entry.originalSource}:${entry.originalLine + 1}:${entry.originalColumn + 1}`;
    });
  }
  return { script, remap };
}
